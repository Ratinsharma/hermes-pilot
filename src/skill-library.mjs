/**
 * Local skill files only. List, add, load, and a run log on disk.
 * Pay steps are not listable. No network and no public store.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { isPayStep, renderSkillMarkdown, skillIrHash, validateSkillIR } from './skill-ir.mjs';

const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const LOG = 'runs.json';
const MAX_IR_BYTES = 512 * 1024;
const MAX_RUNS = 500;

export function skillHasPayStep(skill) {
  return (skill?.steps || []).some(step => isPayStep(step) || (step && step.expect != null));
}

function cleanName(name) {
  return typeof name === 'string' && NAME.test(name) ? name : null;
}

function isInside(root, file) {
  const base = realpathSync(root);
  const next = realpathSync(file);
  const prefix = base.endsWith(sep) ? base : base + sep;
  return next === base || next.startsWith(prefix);
}

function guardPath(root, file) {
  let stats;
  try { stats = lstatSync(file); }
  catch (error) {
    if (error && error.code === 'ENOENT') return { ok: true };
    return { ok: false, error: 'BAD_NAME' };
  }
  if (stats.isSymbolicLink()) return { ok: false, error: 'SYMLINK' };
  try {
    if (!isInside(root, file)) return { ok: false, error: 'BAD_NAME' };
  } catch {
    return { ok: false, error: 'BAD_NAME' };
  }
  return { ok: true, stats };
}

function skillPaths(root, name) {
  const dir = join(root, name);
  const scripts = join(dir, 'scripts');
  return {
    dir,
    scripts,
    ir: join(scripts, 'skill.ir.json'),
    md: join(dir, 'SKILL.md')
  };
}

function guardSkillTree(root, name) {
  const paths = skillPaths(root, name);
  for (const file of [paths.dir, paths.scripts, paths.ir, paths.md]) {
    const guarded = guardPath(root, file);
    if (!guarded.ok) return guarded;
  }
  return { ok: true, ...paths };
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function readLog(root) {
  try {
    const parsed = readJson(join(root, LOG));
    const runs = Array.isArray(parsed?.runs) ? parsed.runs : [];
    return runs.slice(-MAX_RUNS);
  } catch {
    return [];
  }
}

function ratesFor(runs, name) {
  const mine = runs.filter(run => run && run.name === name);
  const healed = mine.filter(run => run.healed === true).length;
  let lastUnhealedPass = null;
  for (const run of mine) {
    if (run.unhealedPass === true && run.healed !== true) lastUnhealedPass = run.at;
  }
  return {
    healRate: mine.length ? healed / mine.length : 0,
    lastUnhealedPass,
    runs: mine.length
  };
}

export function addSkill(root, ir) {
  let validated;
  try { validated = validateSkillIR(ir); }
  catch { return { ok: false, error: 'INVALID_IR', errors: ['IR_NOT_OBJECT'] }; }
  if (!validated.ok) return { ok: false, error: 'INVALID_IR', errors: validated.errors };
  const skill = validated.skill;
  if (skillHasPayStep(ir) || skillHasPayStep(skill)) return { ok: false, error: 'PAY_NOT_LISTABLE' };
  const name = cleanName(skill.name);
  if (!name) return { ok: false, error: 'BAD_NAME' };
  const before = guardSkillTree(root, name);
  if (!before.ok) return before;
  mkdirSync(root, { recursive: true });
  const paths = skillPaths(root, name);
  mkdirSync(paths.scripts, { recursive: true });
  const after = guardSkillTree(root, name);
  if (!after.ok) return after;
  writeFileSync(paths.ir, `${JSON.stringify(skill, null, 2)}\n`);
  writeFileSync(paths.md, renderSkillMarkdown(skill));
  return { ok: true, name, hash: skillIrHash(skill) };
}

export function loadSkill(root, name) {
  const clean = cleanName(name);
  if (!clean) return { ok: false, error: 'BAD_NAME' };
  const guarded = guardSkillTree(root, clean);
  if (!guarded.ok) return guarded;
  if (!existsSync(guarded.dir)) return { ok: false, error: 'SKILL_MISSING' };
  let irStat;
  try { irStat = lstatSync(guarded.ir); }
  catch { return { ok: false, error: 'SKILL_MISSING' }; }
  if (irStat.isSymbolicLink()) return { ok: false, error: 'SYMLINK' };
  if (irStat.size > MAX_IR_BYTES) return { ok: false, error: 'SKILL_TOO_LARGE' };
  let ir;
  try { ir = readJson(guarded.ir); } catch { return { ok: false, error: 'SKILL_MISSING' }; }
  let validated;
  try { validated = validateSkillIR(ir); }
  catch { return { ok: false, error: 'INVALID_IR', errors: ['IR_NOT_OBJECT'] }; }
  if (!validated.ok) return { ok: false, error: 'INVALID_IR', errors: validated.errors };
  if (skillHasPayStep(ir) || skillHasPayStep(validated.skill)) return { ok: false, error: 'PAY_NOT_LISTABLE' };
  return { ok: true, skill: validated.skill, hash: skillIrHash(validated.skill) };
}

export function recordRun(root, entry) {
  const name = cleanName(entry?.name);
  if (!name) return { ok: false, error: 'BAD_NAME' };
  const modelCalls = entry.modelCalls === 0 ? 0 : (Number.isInteger(entry.modelCalls) ? entry.modelCalls : 1);
  const row = {
    name,
    at: typeof entry.at === 'string' && entry.at.length <= 40 ? entry.at : new Date().toISOString(),
    unhealedPass: entry.unhealedPass === true && entry.healed !== true && modelCalls === 0,
    healed: entry.healed === true,
    modelCalls
  };
  mkdirSync(root, { recursive: true });
  let runs = readLog(root);
  runs.push(row);
  if (runs.length > MAX_RUNS) runs = runs.slice(-MAX_RUNS);
  writeFileSync(join(root, LOG), `${JSON.stringify({ runs }, null, 2)}\n`);
  return { ok: true, run: row, ...ratesFor(runs, name) };
}

export function listSkills(root) {
  let names = [];
  try { names = readdirSync(root); } catch { return { ok: true, skills: [] }; }
  const runs = readLog(root);
  const skills = [];
  for (const name of names) {
    if (!cleanName(name)) continue;
    let info;
    try { info = lstatSync(join(root, name)); } catch { continue; }
    if (info.isSymbolicLink() || !info.isDirectory()) continue;
    let loaded;
    try { loaded = loadSkill(root, name); } catch { continue; }
    if (!loaded.ok) continue;
    const stats = ratesFor(runs, loaded.skill.name);
    skills.push({
      name: loaded.skill.name,
      origins: loaded.skill.origins.slice(),
      hash: loaded.hash,
      lastUnhealedPass: stats.lastUnhealedPass,
      healRate: stats.healRate
    });
  }
  skills.sort((left, right) => left.name.localeCompare(right.name));
  return { ok: true, skills };
}
