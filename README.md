# Macros por Voz

App web para registrar comidas por voz o foto y calcular macros.

- `index.html`: la app (sitio estático, se publica en Vercel sin build).
- `supabase/functions/estimate`: función que estima los macros (Gemini gratis con `GEMINI_API_KEY`, o Claude con `ANTHROPIC_API_KEY`).
