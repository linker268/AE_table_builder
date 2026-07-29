import React, { useState, useMemo, useCallback, useRef } from 'react';
import * as XLSX from 'xlsx';
import Papa from 'papaparse';
import { SOC, SOC_ORDER, HEMATOLOGY, CHEMISTRY } from './dictionaries.js';
import {
  detectColumns, normKey, normalizeTerm, suggestMerges, parseGrade, isRelated,
  tabulate, buildSections, sectionsToMarkdown, sectionsToAoa, qcAoa, worstGradeAoa,
  ruleFootnote,
} from './aeLogic.js';

/* 저널별 행 선택 규칙 프리셋 — 실제 표 각주에서 확인한 값입니다.
   Lancet Oncol / Lancet Haematol : grade 1–2 ≥10%, grade 3 이상은 전부 (Caimi 2021, Cheson 2020, Lonial 2019 …)
   NEJM                            : any grade ≥20%, grade 3–4 ≥5%      (Dickinson 2022, Facon 2024 …)
   JCO / Blood                     : any grade ≥10%, grade 3 이상 전부   (Budde 2025, Falchi 2021 …) */
const PRESETS = [
  { key: 'lancet', label: 'Lancet', minAnyPct: 10, minG3Pct: 0 },
  { key: 'nejm',   label: 'NEJM',   minAnyPct: 20, minG3Pct: 5 },
  { key: 'jco',    label: 'JCO·Blood', minAnyPct: 10, minG3Pct: 0 },
  { key: 'full',   label: '전체(필터 없음)', minAnyPct: 0, minG3Pct: null },
];

const C = {
  accent: '#B45309',
  accentSoft: '#FEF3E2',
  accentLine: '#E7C89B',
  text: '#1F2937',
  sub: '#6B7280',
  line: '#E5E7EB',
  bg: '#F8FAFC',
  card: '#FFFFFF',
  warn: '#B91C1C',
  ok: '#15803D',
};

const S = {
  page: { minHeight: '100vh', background: C.bg, color: C.text, fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "Apple SD Gothic Neo", "Malgun Gothic", sans-serif', padding: '28px 20px 80px' },
  wrap: { maxWidth: 1120, margin: '0 auto' },
  card: { background: C.card, border: `1px solid ${C.line}`, borderRadius: 10, padding: 20, marginBottom: 18 },
  h1: { fontSize: 24, fontWeight: 700, margin: '0 0 6px' },
  h2: { fontSize: 15, fontWeight: 700, margin: '0 0 12px', color: C.accent, letterSpacing: 0.2 },
  sub: { fontSize: 13, color: C.sub, lineHeight: 1.6, margin: 0 },
  btn: { background: C.accent, color: '#fff', border: 'none', borderRadius: 6, padding: '8px 14px', fontSize: 13, fontWeight: 600, cursor: 'pointer' },
  btnGhost: { background: '#fff', color: C.accent, border: `1px solid ${C.accentLine}`, borderRadius: 6, padding: '8px 14px', fontSize: 13, fontWeight: 600, cursor: 'pointer' },
  sel: { padding: '6px 8px', fontSize: 13, border: `1px solid ${C.line}`, borderRadius: 6, background: '#fff', maxWidth: 320 },
  drop: (on) => ({ border: `2px dashed ${on ? C.accent : C.accentLine}`, background: on ? C.accentSoft : '#FFFDF9', borderRadius: 10, padding: '26px 18px', textAlign: 'center', cursor: 'pointer' }),
  th: { textAlign: 'left', padding: '8px 10px', borderBottom: `2px solid ${C.accent}`, fontSize: 12, fontWeight: 700, color: C.accent, whiteSpace: 'nowrap' },
  td: { padding: '6px 10px', borderBottom: `1px solid ${C.line}`, fontSize: 13 },
  tag: { display: 'inline-block', fontSize: 11, padding: '2px 7px', borderRadius: 10, background: C.accentSoft, color: C.accent, border: `1px solid ${C.accentLine}`, marginLeft: 6 },
};

const readFile = (file) => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onerror = () => reject(new Error('파일을 읽지 못했습니다.'));
  r.onload = (e) => resolve(e.target.result);
  if (/\.csv$/i.test(file.name)) r.readAsText(file, 'UTF-8'); else r.readAsArrayBuffer(file);
});

export default function App() {
  const [error, setError] = useState(null);
  const [drag, setDrag] = useState(null);

  const [wbSheets, setWbSheets] = useState(null);   // {name: rows[]}
  const [sheetName, setSheetName] = useState('');
  const [fileName, setFileName] = useState('');

  const [cols, setCols] = useState({});
  const [relatedValues, setRelatedValues] = useState(['Yes']);

  const [idList, setIdList] = useState(null);       // string[] | null
  const [idSource, setIdSource] = useState('');
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState('');

  const [termOverrides, setTermOverrides] = useState({});   // normKey -> preferred
  const [rejected, setRejected] = useState({});             // normKey -> true (제안 거부)
  const [socOverrides, setSocOverrides] = useState({});     // term -> SOC

  // 행 선택 규칙: all-grade ≥ minAnyPct%  OR  grade ≥3 ≥ minG3Pct%
  //   minG3Pct = 0    → grade 3 이상은 발생률과 무관하게 전부 표시
  //   minG3Pct = null → grade 3 이상 구제 없음(all-grade 문턱만 적용)
  const [minAnyPct, setMinAnyPct] = useState(10);
  const [minG3Pct, setMinG3Pct] = useState(0);
  const [blockMode, setBlockMode] = useState(2);   // 2블록 기본
  const [showFull, setShowFull] = useState(false); // 화면에서 전체 표를 미리 볼지
  const [tab, setTab] = useState('all');
  const [showTerms, setShowTerms] = useState(false);
  const settingsRef = useRef(null);

  /* ---------------- 파일 로드 ---------------- */

  const loadAeFile = useCallback(async (file) => {
    setError(null);
    try {
      const buf = await readFile(file);
      let sheets = {};
      if (/\.csv$/i.test(file.name)) {
        const res = Papa.parse(buf, { header: true, skipEmptyLines: true });
        sheets = { [file.name]: res.data };
      } else {
        const wb = XLSX.read(buf, { type: 'array' });
        for (const n of wb.SheetNames) sheets[n] = XLSX.utils.sheet_to_json(wb.Sheets[n], { defval: '' });
      }
      const names = Object.keys(sheets).filter((n) => (sheets[n] || []).length > 0);
      if (!names.length) throw new Error('데이터가 있는 시트를 찾지 못했습니다.');
      const pick = names.find((n) => /adverse|이상반응|(^|[^a-z])ae([^a-z]|$)/i.test(n)) || names[0];
      setWbSheets(sheets); setFileName(file.name); setSheetName(pick);
      setCols(detectColumns(Object.keys(sheets[pick][0] || {})));
      setTermOverrides({}); setRejected({}); setSocOverrides({});
    } catch (e) { setError('AE 시트: ' + e.message); }
  }, []);

  const loadIdFile = useCallback(async (file) => {
    setError(null);
    try {
      const buf = await readFile(file);
      let rows;
      if (/\.csv$/i.test(file.name)) rows = Papa.parse(buf, { header: true, skipEmptyLines: true }).data;
      else {
        const wb = XLSX.read(buf, { type: 'array' });
        rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '' });
      }
      if (!rows.length) throw new Error('내용이 비어 있습니다.');
      const headers = Object.keys(rows[0]);
      const idCol = detectColumns(headers).patient || headers[0];
      const ids = Array.from(new Set(rows.map((r) => String(r[idCol] ?? '').trim()).filter(Boolean)));
      if (!ids.length) throw new Error('환자 ID를 찾지 못했습니다.');
      setIdList(ids); setIdSource(`${file.name} · 컬럼 "${idCol}"`);
    } catch (e) { setError('ID 목록: ' + e.message); }
  }, []);

  const applyPaste = () => {
    const ids = Array.from(new Set(pasteText.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean)));
    if (!ids.length) { setError('붙여넣은 내용에서 ID를 찾지 못했습니다.'); return; }
    setIdList(ids); setIdSource(`직접 입력 (${ids.length}명)`); setPasteOpen(false); setError(null);
  };

  const onSheet = (n) => {
    setSheetName(n);
    setCols(detectColumns(Object.keys((wbSheets[n] || [])[0] || {})));
  };

  /* ---------------- 파생값 ---------------- */

  const rawRows = useMemo(() => (wbSheets && sheetName ? wbSheets[sheetName] || [] : []), [wbSheets, sheetName]);
  const headers = useMemo(() => Object.keys(rawRows[0] || {}), [rawRows]);

  const causeValues = useMemo(() => {
    if (!cols.cause) return [];
    return Array.from(new Set(rawRows.map((r) => String(r[cols.cause] ?? '').trim()).filter(Boolean))).sort();
  }, [rawRows, cols.cause]);

  const allPids = useMemo(
    () => Array.from(new Set(rawRows.map((r) => String(r[cols.patient] ?? '').trim()).filter(Boolean))),
    [rawRows, cols.patient],
  );

  const analysisIds = useMemo(() => (idList && idList.length ? idList : allPids), [idList, allPids]);
  const N = analysisIds.length;

  const rows = useMemo(() => {
    const set = new Set(analysisIds);
    return rawRows.filter((r) => set.has(String(r[cols.patient] ?? '').trim()));
  }, [rawRows, analysisIds, cols.patient]);

  const rawTerms = useMemo(
    () => Array.from(new Set(rows.map((r) => String(r[cols.term] ?? '').trim()).filter(Boolean))),
    [rows, cols.term],
  );

  const suggestions = useMemo(() => suggestMerges(rawTerms, SOC), [rawTerms]);

  // 적용된 병합: 제안(거부되지 않은 것) + 사용자 직접 지정
  const effTermOverrides = useMemo(() => {
    const o = {};
    for (const s of suggestions) if (!rejected[s.key]) o[s.key] = s.suggestion;
    return { ...o, ...termOverrides };
  }, [suggestions, rejected, termOverrides]);

  const socMap = useMemo(() => ({ ...SOC, ...socOverrides }), [socOverrides]);

  const countsAll = useMemo(
    () => (cols.patient && cols.term ? tabulate(rows, cols, effTermOverrides, socMap) : {}),
    [rows, cols, effTermOverrides, socMap],
  );
  const relRows = useMemo(
    () => (cols.cause ? rows.filter((r) => isRelated(r[cols.cause], relatedValues)) : []),
    [rows, cols.cause, relatedValues],
  );
  const countsRel = useMemo(
    () => (cols.patient && cols.term && cols.cause ? tabulate(relRows, cols, effTermOverrides, socMap) : {}),
    [relRows, cols, effTermOverrides, socMap],
  );

  const unmapped = useMemo(() => {
    const known = new Set([...HEMATOLOGY, ...CHEMISTRY]);
    return Object.keys(countsAll).filter((t) => !known.has(t) && !socMap[t]).sort();
  }, [countsAll, socMap]);

  const filterOpts = useMemo(() => ({ minAnyPct, minG3Pct, blockMode }), [minAnyPct, minG3Pct, blockMode]);
  const fullOpts = useMemo(() => ({ minAnyPct: 0, minG3Pct: null, blockMode }), [blockMode]);

  // 본문용(규칙 적용) 표
  const sectionsAll = useMemo(() => buildSections(countsAll, N, socMap, filterOpts), [countsAll, N, socMap, filterOpts]);
  const sectionsRel = useMemo(() => buildSections(countsRel, N, socMap, filterOpts), [countsRel, N, socMap, filterOpts]);
  // supplement용 전체 표 — 규칙과 무관하게 항상 함께 만들어 내보냅니다.
  const sectionsAllFull = useMemo(() => buildSections(countsAll, N, socMap, fullOpts), [countsAll, N, socMap, fullOpts]);
  const sectionsRelFull = useMemo(() => buildSections(countsRel, N, socMap, fullOpts), [countsRel, N, socMap, fullOpts]);

  const footnote = useMemo(() => ruleFootnote({ minAnyPct, minG3Pct }), [minAnyPct, minG3Pct]);
  const filterOn = minAnyPct > 0 || minG3Pct !== null;
  const countRows = (secs) => secs.reduce((n, s) => n + s.rows.length, 0);

  const gradeMissing = useMemo(
    () => (cols.grade ? rows.filter((r) => parseGrade(r[cols.grade]) === 0).length : rows.length),
    [rows, cols.grade],
  );
  const idsNotInAe = useMemo(() => {
    const s = new Set(allPids); return analysisIds.filter((i) => !s.has(i));
  }, [allPids, analysisIds]);
  const excludedPids = useMemo(() => {
    const s = new Set(analysisIds); return allPids.filter((i) => !s.has(i));
  }, [allPids, analysisIds]);

  const ready = Boolean(cols.patient && cols.term && cols.grade && rows.length);

  /* ---------------- 내보내기 ---------------- */

  const stamp = () => new Date().toISOString().slice(0, 10).replace(/-/g, '');

  const download = (blob, name) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const exportXlsx = () => {
    const wb = XLSX.utils.book_new();
    const add = (aoa, name) => {
      const ws = XLSX.utils.aoa_to_sheet(aoa);
      ws['!cols'] = [{ wch: 46 }, { wch: 22 }, { wch: 20 }, { wch: 20 }, { wch: 20 }];
      XLSX.utils.book_append_sheet(wb, ws, name);
    };
    add(sectionsToAoa(sectionsAll, N, filterOn ? footnote : null), 'AE_all');
    if (cols.cause) add(sectionsToAoa(sectionsRel, N, filterOn ? footnote : null), 'AE_related');
    // supplement — 전체 표는 규칙과 상관없이 항상 함께 내보냅니다.
    if (filterOn) {
      add(sectionsToAoa(sectionsAllFull, N, 'All adverse events are shown.'), 'AE_all_full');
      if (cols.cause) add(sectionsToAoa(sectionsRelFull, N, 'All adverse events are shown.'), 'AE_related_full');
    }
    if (cols.cause) add(qcAoa(countsAll, countsRel), 'Comparison');
    add(worstGradeAoa(countsAll), 'QC_worst_grade');
    const out = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
    download(new Blob([out], { type: 'application/octet-stream' }), `${stamp()}_AE_table.xlsx`);
  };

  const markdown = () => {
    const L = [`# Adverse events (N = ${N})`, '',
      `*AE Table Builder · source: ${fileName} / sheet "${sheetName}" · 환자당 최고등급 기준*`, ''];
    const fn = filterOn ? footnote : null;
    L.push(sectionsToMarkdown(sectionsAll, 'Table. Adverse events regardless of attribution', 'All AEs, any cause.', N, fn));
    if (cols.cause) L.push('', sectionsToMarkdown(sectionsRel, 'Table. Treatment-related adverse events', `Cause = ${relatedValues.join(' / ')} only.`, N, fn));
    if (filterOn) {
      L.push('', '---', '', '## Supplementary — 전체 표 (필터 없음)', '');
      L.push(sectionsToMarkdown(sectionsAllFull, 'Table S. Adverse events regardless of attribution (all events)', 'All AEs, any cause.', N, 'All adverse events are shown.'));
      if (cols.cause) L.push('', sectionsToMarkdown(sectionsRelFull, 'Table S. Treatment-related adverse events (all events)', `Cause = ${relatedValues.join(' / ')} only.`, N, 'All adverse events are shown.'));
    }
    return L.join('\n');
  };

  const exportMd = () => download(new Blob([markdown()], { type: 'text/markdown;charset=utf-8' }), `${stamp()}_AE_table.md`);
  const copyMd = async () => { try { await navigator.clipboard.writeText(markdown()); alert('마크다운을 클립보드에 복사했습니다.'); } catch { setError('클립보드 복사가 차단되었습니다. 파일로 내려받아 주세요.'); } };

  const exportSettings = () => download(
    new Blob([JSON.stringify({ termOverrides, rejected, socOverrides, relatedValues, minAnyPct, minG3Pct, blockMode }, null, 2)], { type: 'application/json' }),
    `${stamp()}_AE_table_settings.json`);

  const importSettings = async (file) => {
    try {
      const txt = await file.text();
      const j = JSON.parse(txt);
      setTermOverrides(j.termOverrides || {});
      setRejected(j.rejected || {});
      setSocOverrides(j.socOverrides || {});
      if (Array.isArray(j.relatedValues) && j.relatedValues.length) setRelatedValues(j.relatedValues);
      // 행 선택 규칙도 함께 복원 (없으면 현재 값 유지)
      if (typeof j.minAnyPct === 'number') setMinAnyPct(j.minAnyPct);
      if (j.minG3Pct === null || typeof j.minG3Pct === 'number') setMinG3Pct(j.minG3Pct);
      if (j.blockMode === 2 || j.blockMode === 3) setBlockMode(j.blockMode);
      setError(null);
    } catch (e) { setError('설정 파일: ' + e.message); }
  };

  /* ---------------- 화면 ---------------- */

  const Drop = ({ id, label, hint, accept, onFile }) => (
    <div
      style={S.drop(drag === id)}
      onDragOver={(e) => { e.preventDefault(); setDrag(id); }}
      onDragLeave={() => setDrag(null)}
      onDrop={(e) => { e.preventDefault(); setDrag(null); const f = e.dataTransfer.files[0]; if (f) onFile(f); }}
      onClick={() => document.getElementById(`in-${id}`).click()}
    >
      <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 4 }}>{label}</div>
      <div style={{ fontSize: 12, color: C.sub }}>{hint}</div>
      <input id={`in-${id}`} type="file" accept={accept} style={{ display: 'none' }}
             onChange={(e) => { const f = e.target.files[0]; if (f) onFile(f); e.target.value = ''; }} />
    </div>
  );

  const ColSelect = ({ k, label, required }) => (
    <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, marginBottom: 8 }}>
      <span style={{ width: 120, color: C.sub }}>{label}{required && <span style={{ color: C.warn }}> *</span>}</span>
      <select style={S.sel} value={cols[k] ?? ''} onChange={(e) => setCols({ ...cols, [k]: e.target.value || undefined })}>
        <option value="">— 없음 —</option>
        {headers.map((h) => <option key={h} value={h}>{h}</option>)}
      </select>
    </label>
  );

  const Table = ({ sections, caption }) => (
    <div>
      <div style={{ fontSize: 13, color: C.sub, marginBottom: 8 }}>{caption}</div>
      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
        <thead>
          <tr>
            <th style={S.th}>Adverse event</th>
            <th style={{ ...S.th, textAlign: 'right' }}>Any grade, n (%)</th>
            <th style={{ ...S.th, textAlign: 'right' }}>Grade ≥ 3, n (%)</th>
          </tr>
        </thead>
        <tbody>
          {sections.map((s, i) => (
            <React.Fragment key={`${s.label}-${i}`}>
              <tr>
                <td colSpan={3} style={{ ...S.td, background: s.type === 'block' ? C.accentSoft : '#FAFAFA',
                  fontWeight: s.type === 'block' ? 700 : 600, fontStyle: s.type === 'soc' ? 'italic' : 'normal' }}>
                  {s.label}
                </td>
              </tr>
              {s.rows.map((r) => (
                <tr key={s.label + r.term}>
                  <td style={{ ...S.td, paddingLeft: 22 }}>{r.term}</td>
                  <td style={{ ...S.td, textAlign: 'right' }}>{r.any} ({r.anyPct})</td>
                  <td style={{ ...S.td, textAlign: 'right' }}>{r.g3} ({r.g3Pct})</td>
                </tr>
              ))}
            </React.Fragment>
          ))}
          {!sections.length && <tr><td colSpan={3} style={{ ...S.td, color: C.sub }}>표시할 항목이 없습니다.</td></tr>}
        </tbody>
      </table>
    </div>
  );

  return (
    <div style={S.page}>
      <div style={S.wrap}>
        <div style={{ marginBottom: 20 }}>
          <h1 style={S.h1}>AE Table Builder</h1>
          <p style={S.sub}>
            EDC 이상반응 시트를 그대로 올리면 <b>전체 AE 표</b>와 <b>치료관련 AE 표</b>를 만들어 줍니다.
            환자당 최고등급(per-patient worst grade) 기준 · 모든 계산은 브라우저 안에서만 이루어지며 파일은 어디에도 전송되지 않습니다.
          </p>
        </div>

        {error && (
          <div style={{ ...S.card, borderColor: C.warn, background: '#FEF2F2', color: C.warn, fontSize: 13 }}>
            {error}
          </div>
        )}

        {/* 1. 업로드 */}
        <div style={S.card}>
          <h2 style={S.h2}>1 · 파일 올리기</h2>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14 }}>
            <div>
              <Drop id="ae" label="① 이상반응(AE) 시트" hint="EDC total data .xlsx 또는 .csv — 드래그하거나 클릭"
                    accept=".xlsx,.xls,.csv" onFile={loadAeFile} />
              {fileName && (
                <div style={{ fontSize: 12, color: C.sub, marginTop: 8 }}>
                  {fileName}
                  {wbSheets && Object.keys(wbSheets).length > 1 && (
                    <> · 시트{' '}
                      <select style={{ ...S.sel, padding: '3px 6px' }} value={sheetName} onChange={(e) => onSheet(e.target.value)}>
                        {Object.keys(wbSheets).filter((n) => (wbSheets[n] || []).length).map((n) => <option key={n} value={n}>{n}</option>)}
                      </select>
                    </>
                  )}
                  <span style={S.tag}>{rawRows.length} rows</span>
                </div>
              )}
            </div>
            <div>
              <Drop id="ids" label="② 분석대상 ID 목록 (선택)" hint="환자 ID가 든 .xlsx/.csv — 없으면 AE 시트의 전체 환자를 씁니다"
                    accept=".xlsx,.xls,.csv" onFile={loadIdFile} />
              <div style={{ fontSize: 12, color: C.sub, marginTop: 8 }}>
                {idList ? <>{idSource} <span style={S.tag}>N = {idList.length}</span>{' '}
                  <button style={{ ...S.btnGhost, padding: '2px 8px', fontSize: 11 }} onClick={() => { setIdList(null); setIdSource(''); }}>해제</button></>
                  : <>지정 안 함 — AE 시트의 환자 {allPids.length}명이 분모가 됩니다.{' '}
                    <button style={{ ...S.btnGhost, padding: '2px 8px', fontSize: 11 }} onClick={() => setPasteOpen(!pasteOpen)}>직접 붙여넣기</button></>}
              </div>
              {pasteOpen && (
                <div style={{ marginTop: 8 }}>
                  <textarea value={pasteText} onChange={(e) => setPasteText(e.target.value)} rows={4}
                            placeholder="AMC-001 AMC-002 … (줄바꿈·쉼표·공백 구분)"
                            style={{ width: '100%', fontSize: 12, padding: 8, border: `1px solid ${C.line}`, borderRadius: 6, fontFamily: 'monospace' }} />
                  <button style={{ ...S.btn, marginTop: 6 }} onClick={applyPaste}>적용</button>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* 2. 컬럼 매핑 */}
        {rawRows.length > 0 && (
          <div style={S.card}>
            <h2 style={S.h2}>2 · 컬럼 확인 <span style={{ fontWeight: 400, color: C.sub }}>(자동 인식된 값을 확인하고 필요하면 바꾸세요)</span></h2>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0 24px' }}>
              <div>
                <ColSelect k="patient" label="환자 ID" required />
                <ColSelect k="term" label="AE term" required />
                <ColSelect k="grade" label="Grade" required />
              </div>
              <div>
                <ColSelect k="cause" label="Cause (인과성)" />
                {cols.cause && causeValues.length > 0 && (
                  <div style={{ fontSize: 13, marginTop: 4 }}>
                    <div style={{ color: C.sub, marginBottom: 6 }}>“치료관련”으로 볼 값</div>
                    {causeValues.map((v) => (
                      <label key={v} style={{ marginRight: 12, fontSize: 13 }}>
                        <input type="checkbox" checked={relatedValues.includes(v)}
                               onChange={(e) => setRelatedValues(e.target.checked ? [...relatedValues, v] : relatedValues.filter((x) => x !== v))} />{' '}{v}
                      </label>
                    ))}
                  </div>
                )}
              </div>
            </div>
            <div style={{ fontSize: 12, color: C.sub, marginTop: 12, lineHeight: 1.7 }}>
              분석대상 <b>N = {N}</b>명 · 해당 환자의 AE {rows.length}건
              {excludedPids.length > 0 && <> · ID 목록 밖이라 제외된 환자 {excludedPids.length}명</>}
              {idsNotInAe.length > 0 && <> · <span style={{ color: C.warn }}>AE 기록이 없는 대상자 {idsNotInAe.length}명 ({idsNotInAe.slice(0, 5).join(', ')}{idsNotInAe.length > 5 ? ' …' : ''})</span></>}
              {cols.grade && gradeMissing > 0 && <> · <span style={{ color: C.warn }}>Grade를 숫자로 읽지 못한 행 {gradeMissing}건</span></>}
            </div>
          </div>
        )}

        {/* 3. 용어 정리 */}
        {ready && (
          <div style={S.card}>
            <h2 style={S.h2}>3 · 용어 정리
              <span style={{ fontWeight: 400, color: C.sub }}> (raw term {rawTerms.length}개 → 대표 용어 {Object.keys(countsAll).length}개)</span>
            </h2>
            {suggestions.length > 0 && (
              <div style={{ background: C.accentSoft, border: `1px solid ${C.accentLine}`, borderRadius: 8, padding: 12, marginBottom: 12 }}>
                <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 8 }}>
                  자동 병합 제안 {suggestions.length}건 — 맞는지 확인해 주세요
                </div>
                {suggestions.map((s) => (
                  <label key={s.key} style={{ display: 'block', fontSize: 13, marginBottom: 4 }}>
                    <input type="checkbox" checked={!rejected[s.key]}
                           onChange={(e) => setRejected({ ...rejected, [s.key]: !e.target.checked })} />{' '}
                    <code style={{ background: '#fff', padding: '1px 5px', borderRadius: 3 }}>{s.raw}</code>
                    {' → '}<b>{s.suggestion}</b>
                  </label>
                ))}
              </div>
            )}
            <button style={S.btnGhost} onClick={() => setShowTerms(!showTerms)}>
              {showTerms ? '용어 매핑 숨기기' : `용어 매핑 전체 보기 (${rawTerms.length}개)`}
            </button>
            {showTerms && (
              <table style={{ width: '100%', borderCollapse: 'collapse', marginTop: 12 }}>
                <thead><tr><th style={S.th}>원본 표기 (verbatim)</th><th style={S.th}>대표 용어</th></tr></thead>
                <tbody>
                  {rawTerms.slice().sort().map((t) => {
                    const k = normKey(t);
                    const cur = normalizeTerm(t, effTermOverrides, socMap);
                    return (
                      <tr key={t}>
                        <td style={S.td}><code>{t}</code></td>
                        <td style={S.td}>
                          <input value={termOverrides[k] ?? cur}
                                 onChange={(e) => setTermOverrides({ ...termOverrides, [k]: e.target.value })}
                                 style={{ width: '92%', fontSize: 13, padding: '3px 6px', border: `1px solid ${C.line}`, borderRadius: 4,
                                          background: cur !== t ? C.accentSoft : '#fff' }} />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        )}

        {/* 4. SOC 분류 */}
        {ready && (
          <div style={S.card}>
            <h2 style={S.h2}>4 · SOC 분류
              <span style={{ fontWeight: 400, color: C.sub }}> {unmapped.length ? `— 미분류 ${unmapped.length}개를 지정해 주세요` : '— 모두 분류되었습니다'}</span>
            </h2>
            {unmapped.length === 0 ? (
              <div style={{ fontSize: 13, color: C.ok }}>내장 사전으로 모든 용어가 분류되었습니다.</div>
            ) : (
              <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead><tr><th style={S.th}>대표 용어</th><th style={S.th}>System Organ Class</th></tr></thead>
                <tbody>
                  {unmapped.map((t) => (
                    <tr key={t}>
                      <td style={S.td}>{t} <span style={S.tag}>{countsAll[t]?.any ?? 0}명</span></td>
                      <td style={S.td}>
                        <select style={S.sel} value={socOverrides[t] ?? ''} onChange={(e) => setSocOverrides({ ...socOverrides, [t]: e.target.value })}>
                          <option value="">— 미분류 —</option>
                          {SOC_ORDER.filter((s) => s !== 'Unclassified').map((s) => <option key={s} value={s}>{s}</option>)}
                        </select>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <div style={{ marginTop: 12, display: 'flex', gap: 8, alignItems: 'center' }}>
              <button style={S.btnGhost} onClick={exportSettings}>용어·SOC 설정 저장 (.json)</button>
              <button style={S.btnGhost} onClick={() => settingsRef.current.click()}>설정 불러오기</button>
              <input ref={settingsRef} type="file" accept=".json" style={{ display: 'none' }}
                     onChange={(e) => { const f = e.target.files[0]; if (f) importSettings(f); e.target.value = ''; }} />
              <span style={{ fontSize: 12, color: C.sub }}>다음 분석에서 같은 설정을 그대로 재사용할 수 있습니다.</span>
            </div>
          </div>
        )}

        {/* 5. 결과 */}
        {ready && (
          <div style={S.card}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10, marginBottom: 14 }}>
              <div style={{ display: 'flex', gap: 6 }}>
                {[['all', '전체 AE'], ['related', '치료관련 AE']].map(([k, lab]) => (
                  <button key={k} onClick={() => setTab(k)} disabled={k === 'related' && !cols.cause}
                          style={tab === k ? S.btn : { ...S.btnGhost, opacity: (k === 'related' && !cols.cause) ? 0.4 : 1 }}>{lab}</button>
                ))}
              </div>
              <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
                <button style={S.btnGhost} onClick={copyMd}>마크다운 복사</button>
                <button style={S.btnGhost} onClick={exportMd}>.md 저장</button>
                <button style={S.btn} onClick={exportXlsx}>엑셀 저장</button>
              </div>
            </div>

            {/* 행 선택 규칙 */}
            <div style={{ border: `1px solid ${C.line}`, borderRadius: 8, padding: 12, marginBottom: 14, background: C.bg }}>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center', marginBottom: 8 }}>
                <span style={{ fontSize: 12, fontWeight: 600 }}>행 선택 규칙</span>
                {PRESETS.map((p) => {
                  const on = p.minAnyPct === minAnyPct && p.minG3Pct === minG3Pct;
                  return (
                    <button key={p.key}
                            style={{ ...(on ? S.btn : S.btnGhost), padding: '4px 10px', fontSize: 12 }}
                            onClick={() => { setMinAnyPct(p.minAnyPct); setMinG3Pct(p.minG3Pct); }}>
                      {p.label}
                    </button>
                  );
                })}
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14, alignItems: 'center', fontSize: 12, color: C.sub }}>
                <label>
                  all-grade{' '}
                  <select style={{ ...S.sel, padding: '3px 6px' }} value={minAnyPct} onChange={(e) => setMinAnyPct(Number(e.target.value))}>
                    {[0, 5, 10, 15, 20, 30].map((v) => <option key={v} value={v}>{v === 0 ? '문턱 없음' : `≥ ${v}%`}</option>)}
                  </select>
                </label>
                <span style={{ fontWeight: 600 }}>또는(OR)</span>
                <label>
                  grade ≥3{' '}
                  <select style={{ ...S.sel, padding: '3px 6px' }} value={minG3Pct === null ? 'none' : String(minG3Pct)}
                          onChange={(e) => setMinG3Pct(e.target.value === 'none' ? null : Number(e.target.value))}>
                    <option value="none">구제 없음</option>
                    <option value="0">발생 시 전부</option>
                    {[2, 3, 5, 10].map((v) => <option key={v} value={v}>{`≥ ${v}%`}</option>)}
                  </select>
                </label>
                <label>
                  블록{' '}
                  <select style={{ ...S.sel, padding: '3px 6px' }} value={blockMode} onChange={(e) => setBlockMode(Number(e.target.value))}>
                    <option value={2}>2블록 (chemistry는 비혈액학 안)</option>
                    <option value={3}>3블록 (Chemistry 분리)</option>
                  </select>
                </label>
                <label style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                  <input type="checkbox" checked={showFull} onChange={(e) => setShowFull(e.target.checked)} />
                  전체 표 미리보기
                </label>
              </div>
              <div style={{ fontSize: 12, color: C.sub, marginTop: 8, lineHeight: 1.7 }}>
                본문 표 <b style={{ color: C.text }}>{countRows(tab === 'all' ? sectionsAll : sectionsRel)}행</b>
                {' · '}전체(supplement) 표 <b style={{ color: C.text }}>{countRows(tab === 'all' ? sectionsAllFull : sectionsRelFull)}행</b>
                {' — '}필터를 걸어도 전체 표는 <b style={{ color: C.text }}>항상 함께</b> 저장됩니다(엑셀 <code>AE_all_full</code> 시트 · 마크다운 Supplementary).
                <br />
                <span style={{ color: C.text }}>각주:</span> <i>{footnote}</i>
              </div>
            </div>

            {tab === 'all'
              ? <Table sections={showFull ? sectionsAllFull : sectionsAll} caption={`Adverse events regardless of attribution — N = ${N}, 환자당 최고등급 기준${showFull ? ' · 전체 표(필터 없음)' : ''}`} />
              : <Table sections={showFull ? sectionsRelFull : sectionsRel} caption={`Treatment-related adverse events (Cause = ${relatedValues.join(' / ') || '—'}) — N = ${N}, 환자당 최고등급 기준${showFull ? ' · 전체 표(필터 없음)' : ''}`} />}
          </div>
        )}

        {!rawRows.length && (
          <div style={{ ...S.card, fontSize: 13, color: C.sub, lineHeight: 1.8 }}>
            <b style={{ color: C.text }}>이 도구가 하는 일</b><br />
            · 같은 환자에서 같은 AE가 여러 번 나오면 <b>가장 높은 등급 한 번</b>만 셉니다.<br />
            · <code>Thrombocytopenia</code> / <code>Platelet count decreased</code> 처럼 표기가 갈린 용어를 하나로 묶습니다(확인 가능).<br />
            · 혈액학적 이상반응과 비혈액학적 이상반응(SOC별)의 <b>2블록</b>으로 나눕니다. chemistry(ALT·AST·creatinine 등)는 비혈액학 블록의 Investigations 안에 들어갑니다 — Chemistry를 따로 빼는 3블록도 선택할 수 있습니다.<br />
            · 본문 표는 <b>all-grade ≥10% 또는 grade 3 이상 전부</b>(Lancet 계열 관행)로 걸러 내고, <b>전체 표</b>는 supplement용으로 항상 함께 저장합니다.<br />
            · <b>전체 AE</b>와 <b>치료관련 AE</b>(Cause = Yes) 두 가지 표를 동시에 냅니다.<br />
            · 엑셀 · 마크다운으로 내려받을 수 있고, 용어·SOC 설정은 저장해 다음에 다시 씁니다.
          </div>
        )}
      </div>
    </div>
  );
}
