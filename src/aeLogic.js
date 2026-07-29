// AE Table Builder — 계산 로직 (완전 client-side)
// 원칙: 환자당 최고등급(per-patient worst grade).
//   같은 환자에서 같은 AE가 여러 번 발생하면 그 환자는 한 번만,
//   가장 높은 grade로 계산됩니다. 분모 N = 분석대상 환자 수.

import { SYNONYMS, HEMATOLOGY, CHEMISTRY, SOC, SOC_ORDER } from './dictionaries.js';

/* ---------- 컬럼 자동 인식 ---------- */

const PATTERNS = {
  patient: [/^sbj[_ ]?code$/i, /^subject[_ ]?(id|code)$/i, /^pt[_ ]?id$/i, /^patient[_ ]?(id|no|code)$/i, /환자/, /^id$/i, /subject/i, /patient/i],
  term:    [/^ae[_ ]?term$/i, /^ae[_ ]?name$/i, /adverse[_ ]?event/i, /이상반응/, /사건명/, /^term$/i, /^event$/i, /\bterm\b/i],
  grade:   [/^ae[_ ]?grade$/i, /^grade$/i, /등급/, /ctcae/i, /grade/i],
  cause:   [/^cause$/i, /relat/i, /인과/, /attribution/i, /causality/i],
  onset:   [/onset/i, /start[_ ]?date/i, /발현/, /시작/],
  sae:     [/^sae$/i, /serious/i],
  action:  [/^action$/i, /조치/],
};

export function detectColumns(headers) {
  const out = {};
  for (const [key, pats] of Object.entries(PATTERNS)) {
    for (const p of pats) {
      const hit = headers.find((h) => p.test(String(h || '').trim()));
      if (hit !== undefined) { out[key] = hit; break; }
    }
  }
  return out;
}

/* ---------- 용어 정규화 ---------- */

export const normKey = (s) => String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

const titleCase = (s) => {
  const t = String(s ?? '').trim();
  if (!t) return t;
  return t.charAt(0).toUpperCase() + t.slice(1);
};

// 대표 용어 전체 목록 (내장)
export function knownTerms(socMap = SOC) {
  return [...HEMATOLOGY, ...CHEMISTRY, ...Object.keys(socMap)];
}

/**
 * raw term -> 대표 용어
 * 우선순위: 사용자 override > 내장 SYNONYMS > 대표 용어와 대소문자 무시 일치 > 원문(첫 글자 대문자)
 */
export function normalizeTerm(raw, overrides = {}, socMap = SOC) {
  const k = normKey(raw);
  if (!k) return '';
  if (Object.prototype.hasOwnProperty.call(overrides, k)) return overrides[k];
  if (SYNONYMS[k]) return SYNONYMS[k];
  const known = knownTerms(socMap).find((t) => normKey(t) === k);
  if (known) return known;
  return titleCase(raw);
}

/**
 * 사전에 없는 raw term에 대해 "대표 용어가 문자열로 포함되어 있으면" 병합 후보로 제안.
 * 예: 'Lt calf cellulitis' -> 'Cellulitis'
 * 결과는 화면에서 체크박스로 확인/해제할 수 있게 반환만 합니다.
 */
export function suggestMerges(rawTerms, socMap = SOC) {
  const known = knownTerms(socMap);
  const synKeys = Object.keys(SYNONYMS);
  const out = [];
  for (const raw of rawTerms) {
    const k = normKey(raw);
    if (!k || SYNONYMS[k] || known.some((t) => normKey(t) === k)) continue;
    // 가장 긴(=구체적인) 일치 용어를 고름
    let best = null;
    for (const t of known) {
      const nt = normKey(t);
      if (nt.length < 5) continue;
      if (k.includes(nt) && (!best || nt.length > normKey(best).length)) best = t;
    }
    if (!best) {
      for (const sk of synKeys) {
        if (sk.length < 5) continue;
        if (k.includes(sk) && (!best || sk.length > normKey(best).length)) best = SYNONYMS[sk];
      }
    }
    if (best) out.push({ raw: String(raw).trim(), key: k, suggestion: best });
  }
  return out;
}

/* ---------- grade / cause 파싱 ---------- */

export function parseGrade(v) {
  const d = String(v ?? '').replace(/[^0-9]/g, '');
  return d ? parseInt(d.charAt(0), 10) : 0;
}

export function isRelated(v, relatedValues) {
  const s = String(v ?? '').trim().toLowerCase();
  return relatedValues.map((x) => x.toLowerCase()).includes(s);
}

/* ---------- 집계 ---------- */

/**
 * rows: 원본 객체 배열 (분석대상으로 이미 필터된 것)
 * 반환: { term -> { any: n, g3: n, patients: {id: worstGrade} } }
 */
export function tabulate(rows, cols, termOverrides, socMap) {
  const worst = new Map(); // term -> Map(pid -> grade)
  for (const r of rows) {
    const term = normalizeTerm(r[cols.term], termOverrides, socMap);
    if (!term) continue;
    const pid = String(r[cols.patient] ?? '').trim();
    if (!pid) continue;
    const g = parseGrade(r[cols.grade]);
    if (!worst.has(term)) worst.set(term, new Map());
    const m = worst.get(term);
    m.set(pid, Math.max(m.get(pid) ?? 0, g));
  }
  const out = {};
  for (const [term, m] of worst) {
    let g3 = 0;
    for (const g of m.values()) if (g >= 3) g3 += 1;
    out[term] = { any: m.size, g3, patients: Object.fromEntries(m) };
  }
  return out;
}

/* ---------- 표 구성 ---------- */

const pct = (n, N) => (N > 0 ? ((n / N) * 100).toFixed(1) : '0.0');

/**
 * counts -> 화면/내보내기용 섹션 배열
 * [{ type:'block'|'soc', label, rows:[{term, any, anyPct, g3, g3Pct}] }]
 */
export function buildSections(counts, N, socMap, opts = {}) {
  const {
    minAnyPct = 0,
    minG3Pct = null,   // null = grade ≥3 구제 없음 / 숫자 = 그 비율 이상이면 포함 (0 = 1명이라도 있으면 전부)
    hideZero = true,
    blockMode = 2,     // 2 = Hematologic / Non-hematologic (chemistry는 비혈액학 블록 안)
    chemSoc = 'Investigations', // 2블록일 때 chemistry 대표 용어가 들어갈 SOC
  } = opts;            // 3 = Hematology / Chemistry / Non-hematologic
  const keep = (t) => {
    const c = counts[t];
    if (!c) return false;
    if (hideZero && c.any === 0) return false;
    if ((c.any / (N || 1)) * 100 >= minAnyPct) return true;
    if (minG3Pct === null) return false;
    return c.g3 > 0 && (c.g3 / (N || 1)) * 100 >= minG3Pct;
  };
  const mkRow = (t) => ({
    term: t,
    any: counts[t].any,
    anyPct: pct(counts[t].any, N),
    g3: counts[t].g3,
    g3Pct: pct(counts[t].g3, N),
  });
  const byFreq = (a, b) => b.any - a.any || b.g3 - a.g3 || a.term.localeCompare(b.term);

  const sections = [];
  const usedTerms = new Set();

  const hemeLabel = blockMode === 3 ? 'Hematology abnormalities' : 'Hematologic adverse events';
  const hemeRows = HEMATOLOGY.filter(keep).map(mkRow).sort(byFreq);
  hemeRows.forEach((r) => usedTerms.add(r.term));
  if (hemeRows.length) sections.push({ type: 'block', label: hemeLabel, rows: hemeRows });

  if (blockMode === 3) {
    const chemRows = CHEMISTRY.filter(keep).map(mkRow).sort(byFreq);
    chemRows.forEach((r) => usedTerms.add(r.term));
    if (chemRows.length) sections.push({ type: 'block', label: 'Chemistry abnormalities', rows: chemRows });
  }

  const bySoc = {};
  for (const t of Object.keys(counts)) {
    if (usedTerms.has(t) || HEMATOLOGY.includes(t)) continue;
    if (blockMode === 3 && CHEMISTRY.includes(t)) continue;
    if (!keep(t)) continue;
    // 2블록 모드: chemistry 대표 용어는 비혈액학 블록의 Investigations SOC로 편입
    const soc = socMap[t] || (CHEMISTRY.includes(t) ? chemSoc : 'Unclassified');
    (bySoc[soc] ||= []).push(mkRow(t));
  }
  const socSections = SOC_ORDER.filter((s) => bySoc[s]?.length).map((s) => ({
    type: 'soc', label: s, rows: bySoc[s].sort(byFreq),
  }));
  const extra = Object.keys(bySoc).filter((s) => !SOC_ORDER.includes(s)).sort()
    .map((s) => ({ type: 'soc', label: s, rows: bySoc[s].sort(byFreq) }));

  if (socSections.length || extra.length) {
    sections.push({ type: 'block', label: 'Non-hematologic adverse events', rows: [] });
    sections.push(...socSections, ...extra);
  }
  return sections;
}

/* ---------- 표 각주(영문) 자동 생성 ---------- */

/**
 * 화면에서 설정한 행 선택 규칙을 저널 각주 문장으로 그대로 옮깁니다.
 * 규칙을 바꾸면 각주도 함께 바뀌므로 본문과 각주가 어긋날 수 없습니다.
 */
export function ruleFootnote({ minAnyPct = 0, minG3Pct = null } = {}) {
  if (!minAnyPct && minG3Pct === null) return 'All adverse events are shown.';
  if (!minAnyPct && minG3Pct === 0) return 'All adverse events are shown.';
  const head = minAnyPct
    ? `Adverse events are shown if they occurred in at least ${minAnyPct}% of patients at any grade`
    : 'Adverse events are shown';
  if (minG3Pct === null) return `${head}.`;
  if (minG3Pct === 0) return `${head}, or in any patient at grade 3 or higher.`;
  return `${head}, or in at least ${minG3Pct}% of patients at grade 3 or higher.`;
}

/* ---------- 내보내기 ---------- */

export function sectionsToMarkdown(sections, title, note, N, footnote) {
  const L = [];
  L.push(`### ${title}`, '');
  if (note) L.push(`*${note}*`, '');
  L.push(`| Adverse event | Any grade, n (%) | Grade ≥ 3, n (%) |`, `|---|---|---|`);
  for (const s of sections) {
    if (s.type === 'block') L.push(`| **${s.label}** | | |`);
    else L.push(`| *${s.label}* | | |`);
    for (const r of s.rows) L.push(`| ${r.term} | ${r.any} (${r.anyPct}) | ${r.g3} (${r.g3Pct}) |`);
  }
  L.push('');
  if (footnote) L.push(`Data are n (%). ${footnote}`, '');
  L.push(`분모 N = ${N}. 환자당 최고등급(per-patient worst grade) 기준.`, '');
  return L.join('\n');
}

export function sectionsToAoa(sections, N, footnote) {
  const aoa = [['Adverse event', `Any grade, n (%)  (N = ${N})`, `Grade ≥ 3, n (%)`]];
  for (const s of sections) {
    aoa.push([s.type === 'block' ? s.label.toUpperCase() : s.label, '', '']);
    for (const r of s.rows) aoa.push([r.term, `${r.any} (${r.anyPct})`, `${r.g3} (${r.g3Pct})`]);
  }
  if (footnote) { aoa.push(['', '', '']); aoa.push([`Data are n (%). ${footnote}`, '', '']); }
  return aoa;
}

export function qcAoa(countsAll, countsRel) {
  const terms = Array.from(new Set([...Object.keys(countsAll), ...Object.keys(countsRel)])).sort();
  const aoa = [['Adverse event', 'All: any grade', 'All: grade >=3', 'Related: any grade', 'Related: grade >=3']];
  for (const t of terms) {
    const a = countsAll[t] || { any: 0, g3: 0 };
    const r = countsRel[t] || { any: 0, g3: 0 };
    aoa.push([t, a.any, a.g3, r.any, r.g3]);
  }
  return aoa;
}

export function worstGradeAoa(counts) {
  const aoa = [['Adverse event', 'Sbj_Code', 'Worst grade']];
  for (const t of Object.keys(counts).sort()) {
    for (const [pid, g] of Object.entries(counts[t].patients).sort()) aoa.push([t, pid, g]);
  }
  return aoa;
}
