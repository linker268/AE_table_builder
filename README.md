# AE Table Builder

임상시험 EDC의 이상반응(Adverse Events) 시트를 업로드하면 **전체 AE 표**와 **치료관련 AE 표**를 만들어 주는 웹 도구.

업로드한 파일은 **브라우저 안에서만** 처리됩니다. 서버로 전송되지 않습니다.

## 쓰는 법

1. **AE 시트 올리기** — EDC에서 받은 엑셀(.xlsx/.xls) 또는 .csv를 가공 없이 그대로 올립니다.
   Sbj_Code / AE term / Grade / Cause 열을 자동으로 찾고, 틀리면 드롭다운으로 고칠 수 있습니다.
2. **분석대상 ID 목록 올리기(선택)** — 안전성 분석군 ID를 파일로 올리거나 붙여넣으면 분모 N이 확정됩니다.
3. **용어 정리 확인** — 오타·동의어(예: Thrombocytopenia ↔ Platelet count decreased)를 자동 병합하고, 확실하지 않은 병합은 체크박스로 확인받습니다.
4. **SOC 분류** — 내장 사전으로 분류하고, 사전에 없는 용어는 드롭다운으로 직접 지정합니다.
5. **행 선택 규칙 고르기** — 프리셋(Lancet · NEJM · JCO·Blood · 전체) 한 번 클릭이면 본문 표에 남길 행이 정해집니다. 기본값은 **all-grade ≥10% 또는 grade 3 이상 전부**입니다.
6. **결과 확인·내보내기** — 전체 AE / 치료관련 AE 탭을 전환하며 확인하고, 마크다운 복사 · .md · .xlsx로 내보냅니다.

## 표 구조와 행 선택 규칙

- **2블록이 기본**입니다. `Hematologic adverse events`와 `Non-hematologic adverse events`로 나누고, chemistry(ALT·AST·creatinine 등)는 비혈액학 블록의 `Investigations` 안에 들어갑니다. Chemistry를 독립 블록으로 세우는 **3블록**도 드롭다운으로 고를 수 있습니다.
- **행 선택은 이중 규칙(OR)**입니다: `all-grade ≥ __%` **또는** `grade ≥3 ≥ __%`. 두 번째 칸을 `발생 시 전부`로 두면 grade 3 이상 사건은 발생률과 무관하게 모두 남습니다. 단일 cutoff만 쓰면 n이 작을 때 febrile neutropenia 같은 중증 사건이 통째로 사라지기 때문입니다.
- 프리셋: Lancet(10% / 전부) · NEJM(20% / 5%) · JCO·Blood(10% / 전부) · 전체(필터 없음).
- **전체 표는 항상 함께 나옵니다.** 필터를 걸어도 엑셀에 `AE_all_full` · `AE_related_full` 시트가, 마크다운에 `Supplementary — 전체 표` 섹션이 추가됩니다. 본문은 요약, appendix는 전체가 저널 표준입니다.
- 표 각주(`Adverse events are shown if they occurred in at least 10% …`)는 선택한 규칙에 맞춰 **자동 생성**되어 md·xlsx 양쪽에 붙습니다.

근거: `60_Symposium/ZR_ICE_ph2_interim/20_analysis/20260729_AEtable_convention_review.md` (Lancet Oncol · Lancet Haematol · NEJM · JCO · Blood 원저 190편 스캔).

## 집계 규칙

- **환자당 최고등급(per-patient worst grade)**: 한 환자에서 같은 이상반응이 여러 번 발생하면 1명으로 세고 등급은 가장 높은 값을 씁니다.
- 백분율 분모는 분석대상 환자 수(N)이며, 소수 1자리로 표기합니다.
- 치료관련 표는 Cause 열이 `Yes`인 행만 사용합니다(값은 설정에서 변경 가능).

## 개발

```bash
npm install
npm run dev     # 로컬 개발
npm run build   # dist/ 생성
```

Vite 5 + React 18, SheetJS(xlsx), PapaParse. 빌드 산출물은 정적 파일이라 Vercel에 그대로 배포됩니다.
