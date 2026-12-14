import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import Anthropic from "npm:@anthropic-ai/sdk@1.15.0";
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["items", "nota"],
  properties: {
    nota: { type: "string" },
    items: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["nombre", "cantidad", "kcal", "p", "c", "g", "fibra", "supuesto"],
        properties: {
          nombre: { type: "string" },
          cantidad: { type: "string" },
          kcal: { type: "integer" },
          p: { type: "integer" },
          c: { type: "integer" },
          g: { type: "integer" },
          fibra: { type: "integer" },
          supuesto: { type: "string" },
        },
      },
    },
  },
};

// Free option: Google Gemini API (free tier). Model can be changed with the GEMINI_MODEL secret.
function parseLoose(t: string) {
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fence ? fence[1] : t;
  const a = body.indexOf("{"), b = body.lastIndexOf("}");
  return JSON.parse(a >= 0 && b > a ? body.slice(a, b + 1) : body);
}
type Img = { data: string; media_type: string };
async function viaGemini(key: string, prompt: string, imgs: Img[]) {
  // The preview model is often overloaded (503). Retry on other Flash models before giving up.
  const models = [...new Set([Deno.env.get("GEMINI_MODEL") || "gemini-3-flash-preview", "gemini-flash-latest", "gemini-2.5-flash"])];
  const parts: unknown[] = [];
  for (const img of imgs) parts.push({ inline_data: { mime_type: img.media_type, data: img.data } });
  parts.push({ text: prompt + `\n\nResponde SOLO con un objeto JSON, sin texto extra, con esta forma exacta:
{"items":[{"nombre":"Pechuga de pollo a la plancha","cantidad":"6 oz (170 g)","kcal":280,"p":53,"c":0,"g":6,"fibra":0,"supuesto":""}],"nota":""}` });
  const payload = JSON.stringify({ contents: [{ role: "user", parts }], generationConfig: { responseMimeType: "application/json" } });
  let last: Response = json({ error: "upstream" }, 502);
  for (const model of models) {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      body: payload,
    });
    if (r.status === 400 || r.status === 401 || r.status === 403) {
      const d = await r.text();
      console.error("gemini", model, r.status, d.slice(0, 300));
      if (/API key/i.test(d)) return json({ error: "bad_key" }, 500);
      last = json({ error: "bad_request", detail: d.slice(0, 300) }, 500);
      continue;
    }
    if (!r.ok) {
      console.error("gemini", model, r.status, (await r.text()).slice(0, 300));
      last = r.status === 429 ? json({ error: "rate_limited" }, 429) : json({ error: "upstream", status: r.status }, 502);
      continue;
    }
    const d = await r.json();
    const text = (d?.candidates?.[0]?.content?.parts || []).map((p: { text?: string }) => p.text || "").join("");
    if (!text) { console.error("gemini", model, "no text", JSON.stringify(d).slice(0, 300)); last = json({ error: "refused" }, 422); continue; }
    try { return json(parseLoose(text)); } catch { console.error("gemini", model, "bad json", text.slice(0, 200)); last = json({ error: "empty_completion" }, 502); }
  }
  return last;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method" }, 405);

  // Only signed-in users of this app may spend API credit.
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!);
  const { data: u, error: authErr } = await sb.auth.getUser(token);
  if (authErr || !u?.user) return json({ error: "auth" }, 401);

  const geminiKey = Deno.env.get("GEMINI_API_KEY");
  const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
  if (!geminiKey && !apiKey) return json({ error: "no_key" }, 500);

  let body: { text?: string; mealType?: string; image?: Img; images?: Img[] };
  try { body = await req.json(); } catch { return json({ error: "bad_json" }, 400); }
  const text = String(body.text || "").slice(0, 2000);
  const mealType = String(body.mealType || "comida").slice(0, 30);
  const okImg = (i: Img | undefined): i is Img => !!i && typeof i.data === "string" && i.data.length < 4_000_000 &&
      ["image/jpeg", "image/png", "image/webp"].includes(i.media_type);
  const imgs = (Array.isArray(body.images) ? body.images : body.image ? [body.image] : []).filter(okImg).slice(0, 5);
  if (imgs.reduce((n, i) => n + i.data.length, 0) > 12_000_000) return json({ error: "too_big" }, 413);
  if (!text && !imgs.length) return json({ error: "empty" }, 400);

  const prompt = `Eres nutricionista. Estima las calorías y macros de lo que comió esta persona (${mealType.toLowerCase()}).
Usa valores típicos de referencia (USDA y etiquetas comunes en EE.UU. y Latinoamérica). Separa cada alimento o bebida en un ítem.
Si no dice la cantidad, asume una porción típica y explica el supuesto en pocas palabras en "supuesto" (si no hay supuesto, deja "").
Si es comida de restaurante, considera el aceite y las porciones grandes típicas.
${imgs.length === 1 ? "Hay una foto adjunta: si es una etiqueta nutricional, usa sus valores exactos por porción y multiplica por la cantidad que dijo; si es un plato, estima las porciones de lo que se ve." : ""}${imgs.length > 1 ? `Hay ${imgs.length} fotos adjuntas. Cada etiqueta nutricional corresponde a un alimento distinto: identifica de qué producto es cada una, usa sus valores exactos por porción y multiplica por la cantidad que dijo de ese alimento (si no lo dijo, asume 1 porción y explícalo en "supuesto"). Si alguna foto es de un plato, estima las porciones de lo que se ve. No repitas un alimento dos veces.` : ""}
"nota" es una frase corta y útil en español (o "" si no hace falta). Números enteros; p, c, g y fibra en gramos.

Lo que dijo la persona:
<descripcion>${text || "(ver fotos)"}</descripcion>`;

  if (geminiKey) return await viaGemini(geminiKey, prompt, imgs);

  const content: Anthropic.ContentBlockParam[] = [];
  for (const img of imgs) content.push({ type: "image", source: { type: "base64", media_type: img.media_type as "image/jpeg", data: img.data } });
  content.push({ type: "text", text: prompt });

  const client = new Anthropic({ apiKey });
  try {
    const res = await client.messages.create({
      model: "claude-opus-5-5",
      max_tokens: 16000,
      output_config: { effort: "low", format: { type: "json_schema", schema: SCHEMA } },
      messages: [{ role: "user", content }],
    } as Anthropic.MessageCreateParamsNonStreaming);
    if (res.stop_reason === "refusal") return json({ error: "refused" }, 422);
    const t = res.content.find((b) => b.type === "text");
    if (!t || t.type !== "text") return json({ error: "empty_completion" }, 502);
    return json(JSON.parse(t.text));
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) return json({ error: "bad_key" }, 500);
    if (e instanceof Anthropic.RateLimitError) return json({ error: "rate_limited" }, 429);
    if (e instanceof Anthropic.BadRequestError) return json({ error: "bad_request", detail: e.message }, 400);
    if (e instanceof Anthropic.APIError) return json({ error: "upstream", status: e.status }, 502);
    return json({ error: "server" }, 500);
  }
});
