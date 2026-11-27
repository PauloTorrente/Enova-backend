// Loads "el cerebro de Enova" — Pepe's house doctrine for how the AI
// should read data and talk — from cerebro-enova/ at the repo root, and
// hands it to the ask-ai endpoint as extra system-prompt context. Source
// of truth for the content itself is Enova-Pulse's repo (that's where
// Pepe edits it); this is a plain copy kept here because Enova-backend
// is the only one of the two that's actually running at request time —
// Enova-Pulse is a static SPA with no server, so it can't be read from
// at runtime, let alone from Enova-backend's separate deploy on Render.
//
// This file also owns the terminal "visual debug" for the cerebro
// (CEREBRO_DEBUG=1, or NODE_ENV=development): a boot report of which docs
// were loaded, and a per-request trace of every analysis — what went in,
// what came back, and whether the answer actually follows the doctrine.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CEREBRO_ROOT = path.join(__dirname, '../../cerebro-enova');

// ─── Availability ───────────────────────────────────────────────────────
// The cerebro is available on EVERY survey's results — not only on
// surveys created with the "Asesor Enova" seal (Survey.aiEnabled). Set
// CEREBRO_REQUIRE_AI_SEAL=true in .env to go back to the old behaviour
// (regular clients only get it on surveys with aiEnabled = true).
// client_admin always has access either way.
export const CEREBRO_REQUIRE_AI_SEAL = process.env.CEREBRO_REQUIRE_AI_SEAL === 'true';

export const isCerebroAvailable = (survey, role) => {
  if (role === 'client_admin') return true;
  if (!CEREBRO_REQUIRE_AI_SEAL) return true;
  return Boolean(survey?.aiEnabled);
};

// ─── Doc loading ────────────────────────────────────────────────────────
// Each doc opens with a YAML frontmatter block (id/capa/producto/dueno/
// cargar_si/...) that's metadata for picking which docs to load, not
// content for the model to read — stripped before it goes in the prompt.
// \r?\n so a doc saved with Windows line endings still gets stripped.
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/;
const stripFrontmatter = (md) => md.replace(FRONTMATTER_RE, '').trim();
const readFrontmatterField = (md, field) => {
  const fm = md.match(FRONTMATTER_RE)?.[1] || '';
  return fm.match(new RegExp(`^${field}:\\s*(.+)$`, 'm'))?.[1]?.trim() || null;
};

// Read once at module load (these are static files shipped with the
// deploy, not something that changes per-request). nucleo/* has
// cargar_si: siempre — always relevant. modulos/consumer/lectura-
// resultados.md has cargar_si: "la consulta trata de resultados de
// encuestas..." — exactly what askAIAboutSurvey is. The estudios/*
// submodules are each conditional on a specific tipo de estudio (1B, 7,
// 8, 9) that Enova Pulse doesn't tag surveys with yet, so there's no
// reliable signal here to pick the right one — left out rather than
// loading all four regardless of fit.
const DOCS_TO_LOAD = [
  'nucleo/principios.md',
  'nucleo/formato-salida.md',
  'modulos/consumer/lectura-resultados.md',
];

const loadDoc = (relPath) => {
  try {
    const raw = fs.readFileSync(path.join(CEREBRO_ROOT, relPath), 'utf8');
    const content = stripFrontmatter(raw);
    return {
      relPath,
      loaded: Boolean(content),
      id: readFrontmatterField(raw, 'id'),
      version: readFrontmatterField(raw, 'version'),
      frontmatterStripped: !FRONTMATTER_RE.test(content),
      chars: content.length,
      content,
    };
  } catch (err) {
    console.error(`[results.cerebro] missing doc ${relPath}:`, err.message);
    return { relPath, loaded: false, error: err.message, chars: 0, content: '' };
  }
};

export const CEREBRO_DOCS = DOCS_TO_LOAD.map(loadDoc);

export const CEREBRO_CONTEXT = CEREBRO_DOCS
  .map((d) => d.content)
  .filter(Boolean)
  .join('\n\n---\n\n');

// Docs present on disk but intentionally not loaded (see comment above).
const listAllDocs = (dir = CEREBRO_ROOT, prefix = '') => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory()
        ? listAllDocs(path.join(dir, e.name), `${prefix}${e.name}/`)
        : e.name.endsWith('.md') ? [`${prefix}${e.name}`] : []
    );
  } catch {
    return [];
  }
};

// ─── Margin of error ────────────────────────────────────────────────────
// lectura-resultados.md §3: "El backend calcula el margen de cada cifra;
// la IA no lo estima de memoria." 95% confidence, worst case p = 0.5 —
// same reference table the doc uses (n=100 → ±10 … n=500 → ±4,4).
export const marginOfErrorPct = (n) => (n > 0 ? 1.96 * Math.sqrt(0.25 / n) * 100 : null);

// ─── Terminal visual debug ──────────────────────────────────────────────
export const CEREBRO_DEBUG =
  process.env.CEREBRO_DEBUG === '1' ||
  process.env.CEREBRO_DEBUG === 'true' ||
  (process.env.CEREBRO_DEBUG !== '0' && process.env.NODE_ENV === 'development');

const useColor = process.stdout.isTTY || process.env.FORCE_COLOR === '1';
const paint = (code) => (s) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const c = {
  bold: paint('1'), dim: paint('2'), red: paint('31'), green: paint('32'),
  yellow: paint('33'), blue: paint('34'), magenta: paint('35'), cyan: paint('36'),
};
const OK = c.green('✔');
const FAIL = c.red('✖');
const WARN = c.yellow('●');
const WIDTH = 72;
const rule = (ch = '─') => c.magenta(ch.repeat(WIDTH));
const header = (title) => {
  console.log('\n' + rule('━'));
  console.log(c.magenta(c.bold(`  🧠 ${title}`)));
  console.log(rule('━'));
};
const kv = (k, v) => console.log(`  ${c.dim(k.padEnd(22))} ${v}`);
const fmtNum = (n) => Number(n).toLocaleString('es-ES');
const indent = (text, max = 900) => {
  const t = text.length > max ? `${text.slice(0, max)}${c.dim(` … (+${text.length - max} chars)`)}` : text;
  return t.split('\n').map((l) => `  ${c.dim('│')} ${l}`).join('\n');
};

export const printCerebroBootReport = ({ force = false } = {}) => {
  if (!CEREBRO_DEBUG && !force) return;
  header('CEREBRO ENOVA — carga de documentos');
  kv('Raíz', CEREBRO_ROOT);
  for (const d of CEREBRO_DOCS) {
    const status = d.loaded ? OK : FAIL;
    const meta = d.loaded
      ? `${c.dim(`id=${d.id || '?'} v${d.version || '?'}`)} ${fmtNum(d.chars)} chars` +
        (d.frontmatterStripped ? '' : ` ${WARN} ${c.yellow('frontmatter NO removido')}`)
      : c.red(d.error || 'vacío');
    console.log(`  ${status} ${d.relPath.padEnd(56)} ${meta}`);
  }
  const loadedSet = new Set(DOCS_TO_LOAD);
  for (const p of listAllDocs().filter((p) => !loadedSet.has(p))) {
    console.log(`  ${c.dim('○')} ${c.dim(p.padEnd(56))} ${c.dim('no cargado (condicional, ver cargar_si)')}`);
  }
  const allOk = CEREBRO_DOCS.every((d) => d.loaded);
  console.log(rule());
  kv('Contexto total', `${fmtNum(CEREBRO_CONTEXT.length)} chars (~${fmtNum(Math.round(CEREBRO_CONTEXT.length / 4))} tokens)`);
  kv('Disponibilidad', CEREBRO_REQUIRE_AI_SEAL
    ? c.yellow('solo encuestas con aiEnabled (CEREBRO_REQUIRE_AI_SEAL=true)')
    : c.green('todas las encuestas'));
  kv('API key Anthropic', process.env.ANTHROPIC_API_KEY ? OK + ' configurada' : FAIL + c.red(' falta ANTHROPIC_API_KEY'));
  kv('Estado', allOk ? c.green(c.bold('CEREBRO OPERATIVO')) : c.red(c.bold('CEREBRO INCOMPLETO')));
  console.log(rule('━') + '\n');
};

// Heuristic checks of an answer against the doctrine — "is the cerebro
// actually shaping this analysis, or is it a generic bot answer?". Not a
// grader; a quick visual signal for whoever is watching the terminal.
const HEDGES = [/la muestra indica/i, /parecer[ií]a indicar/i, /punto a considerar/i, /hip[oó]tesis de trabajo/i, /los datos muestran/i, /se[ñn]al/i];
const FORBIDDEN = [/est[aá] demostrado/i, /el consumidor prefiere/i, /sin duda/i];
export const checkDoctrine = (answer, { scopeRefusal } = {}) => {
  const text = answer || '';
  if (scopeRefusal && text.trim() === scopeRefusal) {
    return [{ ok: true, label: 'Respuesta = negativa de alcance (pregunta fuera de alcance)' }];
  }
  // First real paragraph — skip markdown headings ("# Análisis…") and rules.
  const firstPara = text.split(/\n\s*\n/).map((p) => p.trim())
    .find((p) => p && !/^#{1,6}\s/.test(p) && !/^[-*_]{3,}$/.test(p)) || '';
  const forbiddenHits = FORBIDDEN.filter((r) => r.test(text)).map((r) => text.match(r)[0]);
  return [
    { ok: HEDGES.some((r) => r.test(text)), label: 'Lenguaje graduado de hipótesis ("La muestra indica…", "Parecería…")' },
    { ok: forbiddenHits.length === 0, label: forbiddenHits.length ? `Frases prohibidas: ${forbiddenHits.join(', ')}` : 'Sin frases prohibidas ("está demostrado", "sin duda"…)' },
    { ok: /\d/.test(firstPara), label: 'Conclusión primero, con un número que la sostiene' },
    { ok: /recomend|acci[oó]n|suger|deber[ií]a|conviene|pr[oó]ximo paso/i.test(text), label: 'Recomendación accionable' },
    { ok: /supuesto|l[ií]mite|margen|muestra (chica|peque)|no sabemos|cautela/i.test(text), label: 'Supuestos / límites / margen de error' },
  ];
};

// Returns a tracer for one AI call; call .done(result) when it finishes.
export const startCerebroTrace = ({ endpoint, surveyId, clientId, role, question, respondentCount, answerRows, systemPrompt, prompt }) => {
  const t0 = Date.now();
  if (CEREBRO_DEBUG) {
    header(`CEREBRO ENOVA — análisis en curso (${endpoint})`);
    kv('Encuesta', `#${surveyId}`);
    kv('Cliente / rol', `#${clientId ?? '?'} / ${role || 'client'}`);
    kv('Encuestados (n)', `${respondentCount}  ${c.dim(`margen ±${marginOfErrorPct(respondentCount)?.toFixed(1)} pts al 95%`)}`);
    kv('Filas de respuesta', fmtNum(answerRows));
    const usesCerebro = Boolean(systemPrompt && systemPrompt.includes(CEREBRO_CONTEXT.slice(0, 200)));
    kv('Cerebro en system', usesCerebro ? `${OK} sí (${fmtNum(CEREBRO_CONTEXT.length)} chars)` : `${FAIL} ${c.red('NO — el análisis sería genérico')}`);
    kv('System prompt', `${fmtNum(systemPrompt?.length || 0)} chars`);
    kv('User prompt', `${fmtNum(prompt?.length || 0)} chars`);
    console.log(c.cyan('  Pregunta del cliente:'));
    console.log(indent(question || '', 500));
  }
  return {
    done: (result, { scopeRefusal } = {}) => {
      if (!CEREBRO_DEBUG) return;
      const ms = Date.now() - t0;
      console.log(rule());
      if (!result?.ok) {
        kv('Resultado', `${FAIL} ${c.red(`error ${result?.status || ''} ${result?.message || ''}`)} ${c.dim(`(${ms} ms)`)}`);
        console.log(rule('━') + '\n');
        return;
      }
      kv('Modelo', result.model || '?');
      kv('Tiempo', `${fmtNum(ms)} ms`);
      if (result.usage) {
        kv('Tokens', `entrada ${fmtNum(result.usage.input_tokens)} · salida ${fmtNum(result.usage.output_tokens)}`);
      }
      kv('stop_reason', result.stopReason === 'max_tokens' ? `${WARN} ${c.yellow('max_tokens (respuesta cortada)')}` : (result.stopReason || '?'));
      console.log(c.cyan('  Respuesta de la IA:'));
      console.log(indent(result.text || '', 1500));
      console.log(c.cyan('  Chequeo de doctrina (¿el cerebro está haciendo el análisis?):'));
      const checks = checkDoctrine(result.text, { scopeRefusal });
      for (const ch of checks) console.log(`  ${ch.ok ? OK : WARN} ${ch.label}`);
      const passed = checks.filter((x) => x.ok).length;
      const verdict = passed === checks.length
        ? c.green(c.bold(`${passed}/${checks.length} — el análisis sigue la doctrina del cerebro`))
        : passed >= 3
          ? c.yellow(c.bold(`${passed}/${checks.length} — sigue la doctrina parcialmente`))
          : c.red(c.bold(`${passed}/${checks.length} — la respuesta NO parece guiada por el cerebro`));
      kv('Veredicto', verdict);
      console.log(rule('━') + '\n');
    },
  };
};
