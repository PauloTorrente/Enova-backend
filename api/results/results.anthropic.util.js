// Shared helper for the two AI-assist endpoints in this folder
// (evaluate-ai and ask-ai) — one place that knows how to call Claude, so
// the model name, error handling and API shape only live once.
const ANTHROPIC_API_URL = 'https://api.anthropic.com/v1/messages';
// Haiku: cheapest/fastest Claude model — the right fit for short
// evaluation/Q&A tasks on a small budget (see .env#ANTHROPIC_API_KEY).
const MODEL = 'claude-haiku-4-5-20251001';

export const isAIConfigured = () => Boolean(process.env.ANTHROPIC_API_KEY);

// Returns { ok: true, text } or { ok: false, status, message } — callers
// turn the failure case into their own HTTP response instead of this
// helper doing it, since the right status/message differs per endpoint.
export const callClaude = async ({ system, prompt, maxTokens = 300 }) => {
  let response;
  try {
    response = await fetch(ANTHROPIC_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: maxTokens,
        system,
        messages: [{ role: 'user', content: prompt }],
      }),
      // Never let a slow AI call hold the request (and the client) forever.
      signal: AbortSignal.timeout(45_000),
    });
  } catch (networkError) {
    // DNS/TLS/timeout — previously this threw out of callClaude and the
    // caller answered a generic 500; now it's the same 502 as an API error.
    console.error('[results.anthropic] Could not reach Anthropic API:', networkError.message);
    return { ok: false, status: 502, message: 'Error al contactar el servicio de IA' };
  }

  if (!response.ok) {
    const errBody = await response.text();
    console.error(`[results.anthropic] Anthropic API error (${response.status}):`, errBody);
    return { ok: false, status: 502, message: 'Error al contactar el servicio de IA' };
  }

  let data;
  try {
    data = await response.json();
  } catch {
    console.error('[results.anthropic] Anthropic API returned non-JSON body');
    return { ok: false, status: 502, message: 'Error al contactar el servicio de IA' };
  }
  const text = data?.content?.[0]?.text || '';
  // usage/model/stopReason are only for the cerebro terminal trace
  // (results.cerebro.util.js) — callers that don't care can ignore them.
  return { ok: true, text, usage: data.usage, model: data.model, stopReason: data.stop_reason };
};

export const buildTranscript = (answers) =>
  answers.map((a, i) => `${i + 1}. ${a.question}\nRespuesta: ${JSON.stringify(a.answer)}`).join('\n\n');
