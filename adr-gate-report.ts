// The markdown report of an ADR gate run (split out of adr-gate.ts).

import type { AdrGateFinding, AdrGateLocation, AdrGateResult } from './adr-gate.ts';

function cell(value: string | number | null): string {
  return String(value ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ');
}

function decisionState(finding: AdrGateFinding): string {
  if (finding.cleared) return `cleared (${finding.decision?.decision})`;
  if (finding.decision) return `${finding.decision.decision} (not cleared)`;
  if (finding.lapsed) return `lapsed ${finding.lapsed.id}`;
  if (finding.previousDecision) return `previously decided ${finding.previousDecision.id}; evidence changed, reconfirmation required`;
  if (finding.carried) return `carried ${finding.carried.id}`;
  return finding.verdict === 'uncertain' ? 'unresolved (advisory unless adr.flagUncertain)' : 'unresolved';
}

/** A finding's target with the symbol or lines it came from, e.g. `src/a.cs:120-188 (Handle)`. */
export function targetWithLocation(target: string, location: AdrGateLocation | undefined): string {
  if (!location) return target;
  const lines = location.startLine !== undefined ? `:${location.startLine}${location.endLine !== undefined && location.endLine !== location.startLine ? `-${location.endLine}` : ''}` : '';
  const file = location.file ?? target;
  return `${file}${lines}${location.symbol ? ` (${location.symbol})` : ''}`;
}

function uncertainBand(probability: number | null): boolean {
  return probability !== null && probability >= 0.4 && probability <= 0.6;
}

/** #310.5: uncertain findings outside the review band, rolled up by ADR and file. */
function uncertainRollup(findings: readonly AdrGateFinding[]): {adrId: string; file: string; count: number}[] {
  const counts = new Map<string, {adrId: string; file: string; count: number}>();
  for (const finding of findings) {
    if (finding.verdict !== 'uncertain' || uncertainBand(finding.probability)) continue;
    const file = finding.location?.file ?? finding.target;
    const key = `${finding.adrId}\u0000${file}`;
    const entry = counts.get(key) ?? {adrId: finding.adrId, file, count: 0};
    entry.count += 1;
    counts.set(key, entry);
  }
  return [...counts.values()].sort((a, b) => a.adrId.localeCompare(b.adrId) || a.file.localeCompare(b.file));
}

/** Render a review table followed by the gate's final BLOCKED or PASS line. */
/** ADR 0019: calibration, compiled checks and pair selection, for the report. */
function calibrationLines(result: AdrGateResult): string[] {
  const lines: string[] = [];
  const calibration = result.calibration;
  if (calibration && calibration.uncheckable.length > 0) {
    lines.push('', '### Not checkable as written', '', 'The judge could not tell these rules\' examples apart, so they were not judged. Rewrite the rule or its examples.', '', '| ADR/rule | Reason |', '| --- | --- |');
    for (const entry of calibration.uncheckable) lines.push(`| ${cell(`${entry.adrId}/${entry.ruleId}`)} | ${cell(entry.reason)} |`);
  }
  if (calibration && calibration.calibrated + calibration.uncheckable.length + calibration.errors > 0) {
    lines.push('', `Calibration: ${calibration.calibrated} calibrated, ${calibration.uncheckable.length} not checkable, ${calibration.uncalibrated} without examples, ${calibration.errors} errors.`);
  }
  if (result.compiled) {
    lines.push('', `Compiled checks: ${result.compiled.contradicts} contradicted, ${result.compiled.conforms} conformed, ${result.compiled.undecided} left to the judge (no model call for decided pairs).`);
  }
  const selection = result.pairSelection;
  if (selection && selection.mode !== 'off') {
    lines.push('', `Pair selection (${selection.mode}): ${selection.kept} of ${selection.considered} rule/subject pairs judged; ${selection.irrelevant + selection.reverse} untouched by the change${selection.failed > 0 ? `; ${selection.failed} selection calls failed and their pairs were kept` : ''}.`);
  }
  return lines;
}

export function renderGateMarkdown(result: AdrGateResult, ids?: readonly string[]): string {
  const lines = [
    '| ADR/rule | Target | Verdict | Probability | Lines | Decision |',
    '| --- | --- | --- | --- | --- | --- |',
  ];
  for (const [index, finding] of result.findings.entries()) {
    // #310.5: only uncertain cells a reviewer can still act on are listed individually.
    if (finding.verdict === 'uncertain' && !uncertainBand(finding.probability)) continue;
    const id = ids?.[index];
    const span = finding.evidence ? `${finding.evidence.startLine}-${finding.evidence.endLine}` : '';
    lines.push(
      `| ${id ? `${cell(id)} ` : ''}${cell(`${finding.adrId}/${finding.ruleId}`)} | ${cell(targetWithLocation(finding.target, finding.location))} | ${cell(finding.verdict)} | ${cell(finding.probability)} | ${cell(span)} | ${cell(decisionState(finding))} |`,
    );
  }
  const rollup = uncertainRollup(result.findings);
  if (rollup.length > 0) {
    lines.push('', '| ADR | File | Uncertain cells outside 0.4-0.6 |', '| --- | --- | --- |');
    for (const entry of rollup) lines.push(`| ${cell(entry.adrId)} | ${cell(entry.file)} | ${cell(entry.count)} |`);
  }
  const statusSkips = (result.skippedReasons ?? []).filter((entry) => entry.reason.startsWith('status:'));
  if (statusSkips.length > 0) {
    lines.push('', `${statusSkips.length} ADRs not checked: status not Accepted (${statusSkips.map((entry) => entry.id).join(', ')})`);
  }
  const lexical = result.prefiltered?.lexical ?? (result.prefiltered && !result.prefiltered.language && !result.prefiltered.symbols ? result.prefiltered : undefined);
  if (lexical && lexical.pairs > 0) {
    lines.push(
      '',
      `Pre-filtered: ${lexical.pairs} ADR/file pair${lexical.pairs === 1 ? '' : 's'} (${lexical.cells} cell${lexical.cells === 1 ? '' : 's'}) shared no words with their ADR and were not judged; rerun with --no-prefilter to judge them.`,
    );
  }
  const language = result.prefiltered?.language;
  if (language && language.pairs > 0) {
    lines.push(
      '',
      `Language-filtered: ${language.pairs} rule/file pair${language.pairs === 1 ? '' : 's'} were not judged because the rule is specific to another language than the file; rerun with --no-prefilter to judge them.`,
    );
  }
  const symbols = result.prefiltered?.symbols;
  if (symbols && symbols.pairs > 0) {
    lines.push(
      '',
      `Symbol-filtered: ${symbols.pairs} ADR/file pair${symbols.pairs === 1 ? '' : 's'} were not judged because no changed symbol matched applies_to.symbols.`,
    );
  }
  lines.push(...calibrationLines(result));
  const unchecked = result.coverage?.filter((entry) => entry.scoped > 0 && entry.compiled + entry.judged === 0) ?? [];
  if (unchecked.length > 0) {
    lines.push('', `${unchecked.length} scoped rule(s) received no verdict (${unchecked.slice(0, 10).map((entry) => `${entry.adrId}/${entry.ruleId}`).join(', ')}). See coverage in --json for per-rule counts.`);
  }
  if (result.units && result.units.decomposedPairs > 0) {
    const levels = Object.entries(result.units.levels).filter(([, count]) => count > 0).map(([level, count]) => `${count} ${level}`).join(', ');
    lines.push('', `Decomposed: ${result.units.decomposedPairs} rule/subject pair${result.units.decomposedPairs === 1 ? ' was' : 's were'} too large for one request and judged in units (${levels}); nothing was truncated.`);
  }
  if (result.errors && result.errors.length > 0) {
    lines.push('', '| ADR/rule | Target | Error | Provider message |', '| --- | --- | --- | --- |');
    for (const error of result.errors.slice(0, 50)) {
      lines.push(`| ${cell(`${error.adrId}/${error.ruleId}`)} | ${cell(targetWithLocation(error.target, error.location))} | ${cell(error.kind)} | ${cell(error.message.slice(0, 160))} |`);
    }
    if (result.errors.length > 50) lines.push('', `${result.errors.length - 50} more error rows in --json output.`);
  }
  if (result.discrimination?.noDiscrimination) {
    lines.push(
      '',
      `NO_DISCRIMINATION: ${result.discrimination.uncertain} of ${result.discrimination.checked} checked cells were uncertain (${Math.round(result.discrimination.ratio * 100)}%).`,
    );
  }
  lines.push(
    '',
    result.inconclusive
      ? `INCONCLUSIVE${result.inconclusiveReason ? `: ${result.inconclusiveReason}` : ''}`
      : result.blocked
        ? 'BLOCKED'
        : 'PASS',
  );
  return lines.join('\n');
}
