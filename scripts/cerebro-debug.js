// Visual debug of the cerebro Enova in the terminal.
//
//   npm run cerebro:debug                       → docs loaded + dry run with sample data (no API call)
//   npm run cerebro:debug -- --live             → same sample data, real call to Claude (needs ANTHROPIC_API_KEY)
//   npm run cerebro:debug -- --survey 42        → real responses of survey #42 from the DB, dry run
//   npm run cerebro:debug -- --survey 42 --live --q "¿Qué segmento acepta mejor el producto?"
//   npm run cerebro:debug -- --show-prompt      → also prints the full system prompt
//
// Uses the exact same ASK_SYSTEM_PROMPT / transcript / margin-of-error as
// POST /client/survey/:id/ask-ai, so what you see here is what the
// endpoint sends. To see the trace on real requests instead, start the
// server with CEREBRO_DEBUG=1.
import dotenv from 'dotenv';
dotenv.config();
process.env.CEREBRO_DEBUG = '1';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };

const live = flag('--live');
const surveyId = opt('--survey');
const question = opt('--q') || '¿Qué nos dicen estas respuestas sobre la aceptación del producto y qué deberíamos hacer?';

const { printCerebroBootReport, startCerebroTrace, marginOfErrorPct } = await import('../api/results/results.cerebro.util.js');
const { ASK_SYSTEM_PROMPT, SCOPE_REFUSAL, buildSurveyTranscript } = await import('../api/results/results.client.ai-evaluation.controller.js');
const { callClaude, isAIConfigured } = await import('../api/results/results.anthropic.util.js');

printCerebroBootReport({ force: true });

if (flag('--show-prompt')) {
  console.log('──── SYSTEM PROMPT COMPLETO ────\n' + ASK_SYSTEM_PROMPT + '\n────────────────────────────────\n');
}

// Small synthetic survey (concept test of a yogurt jelly) — only used when
// no --survey id is given, so the debug works without a database.
const SAMPLE = (() => {
  // Seeded PRNG so every run sends the same data, without the repeating
  // pattern a modulo-based generator produces.
  let seed = 20261109;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
  const pick = (opts, weights) => {
    let r = rnd() * weights.reduce((a, b) => a + b, 0);
    for (let i = 0; i < opts.length; i++) { if ((r -= weights[i]) < 0) return opts[i]; }
    return opts[opts.length - 1];
  };
  const intent = ['Definitivamente lo compraría', 'Probablemente lo compraría', 'No sé', 'Probablemente no lo compraría', 'Definitivamente no lo compraría'];
  const price = ['Menos de 15', 'Entre 15 y 20', 'Entre 20 y 25', 'Más de 25'];
  const why = ['Me gusta que sea más sano que la gelatina normal', 'Depende del precio', 'Para la lonchera de mis hijos', 'No me convence el sabor a yogur', 'Lo probaría si está en promoción', 'Ya compro yogur, no necesito otra cosa', 'Suena raro, gelatina de yogur'];
  const rows = [];
  for (let u = 1; u <= 120; u++) {
    rows.push({ userId: u, question: '¿Qué tan probable es que compres una gelatina hecha de yogur?', answer: pick(intent, [18, 34, 25, 15, 8]) });
    rows.push({ userId: u, question: '¿Cuánto pagarías por un vaso de 150 g (Bs)?', answer: pick(price, [35, 40, 18, 7]) });
    if (rnd() < 0.35) rows.push({ userId: u, question: '¿Por qué?', answer: pick(why, [5, 6, 4, 3, 3, 2, 2]) });
  }
  return rows;
})();

let results = SAMPLE;
let source = 'datos de ejemplo (120 encuestados sintéticos)';

if (surveyId) {
  try {
    const { sequelize } = await import('../config/database.js');
    const { default: Result } = await import('../api/results/results.model.js');
    await sequelize.authenticate();
    results = (await Result.findAll({ where: { surveyId }, order: [['id', 'ASC']] })).map((r) => r.get({ plain: true }));
    source = `encuesta #${surveyId} (base de datos)`;
    await sequelize.close();
    if (!results.length) {
      console.error(`La encuesta #${surveyId} no tiene respuestas.`);
      process.exit(1);
    }
  } catch (err) {
    console.error(`No se pudo leer la encuesta #${surveyId} de la base de datos: ${err.message}`);
    process.exit(1);
  }
}

const respondentCount = new Set(results.map((r) => r.userId)).size;
const moe = marginOfErrorPct(respondentCount);
// Same prompt shape as askAIAboutSurvey.
const prompt = `Esta encuesta tiene ${respondentCount} encuestado(s) (n=${respondentCount}). Margen de error calculado por el backend: ±${moe.toFixed(1)} puntos porcentuales (95% de confianza, proporción cercana a 50%). Usa este margen para graduar la fuerza de cada señal; no lo recalcules.

Estas son todas las respuestas, agrupadas por pregunta:

${buildSurveyTranscript(results)}

Pregunta del administrador sobre esta encuesta: ${question.trim()}`;

console.log(`Fuente: ${source}`);
const trace = startCerebroTrace({
  endpoint: live ? 'debug --live' : 'debug (dry run)',
  surveyId: surveyId || 'ejemplo',
  clientId: 'cli',
  role: 'client_admin',
  question,
  respondentCount,
  answerRows: results.length,
  systemPrompt: ASK_SYSTEM_PROMPT,
  prompt,
});

if (!live) {
  console.log('\n  Dry run: no se llamó a la API. Agrega --live para ver la respuesta real y el chequeo de doctrina.\n');
  process.exit(0);
}
if (!isAIConfigured()) {
  console.error('Falta ANTHROPIC_API_KEY en .env — no se puede hacer la llamada --live.');
  process.exit(1);
}

const result = await callClaude({ system: ASK_SYSTEM_PROMPT, prompt, maxTokens: 1500 });
trace.done(result, { scopeRefusal: SCOPE_REFUSAL });
process.exit(result.ok ? 0 : 1);
