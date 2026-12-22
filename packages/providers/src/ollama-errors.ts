/**
 * What an Ollama server says when a request fails for a reason the owner can fix, as fixed words.
 *
 * A failed request crosses the worker boundary only as a classification built from fixed words (provider-errors.ts). Ollama's own
 * failures arrive as plain text in an HTTP 400/404/500 body ("model requires more system memory (10.2 GiB) than is available
 * (7.4 GiB)", "registry.ollama.ai/library/x does not support tools"), which the status alone would call "서버 오류 — 다시 시도".
 * The patterns below name the cause instead: `reason` is the fixed English that travels in the worker's `errorMessage`, `ko` what
 * the owner reads. Only numbers are taken from the server's text.
 * The message shapes are those of the Ollama server AgentOS was tested with (0.12–0.13, see docs/ollama.md); an unknown wording
 * falls back to the general classification.
 */
export interface OllamaErrorReason { reason: string; ko: string }
const rows: readonly { test: RegExp; reason: (match: RegExpExecArray) => string; ko: string }[] = [
  { test: /requires more system memory \(([\d.]+)\s*GiB\) than is available \(([\d.]+)\s*GiB\)/i, reason: match => `ollama out of memory (needs ${match[1]} GiB, ${match[2]} GiB free)`,
    ko: '메모리가 부족해 모델을 올리지 못했습니다 — 더 작은 모델(또는 낮은 양자화)을 쓰거나, 올라와 있는 다른 모델을 내리세요(`ollama stop <모델>`).' },
  { test: /requires more system memory|out of memory|insufficient (?:system )?memory|not enough (?:system )?(?:memory|vram)|cudaMalloc failed|failed to allocate|unable to allocate|memory layout cannot be allocated/i, reason: () => 'ollama out of memory',
    ko: '메모리가 부족해 모델을 올리지 못했습니다 — 더 작은 모델(또는 낮은 양자화)을 쓰거나, 올라와 있는 다른 모델을 내리세요(`ollama stop <모델>`).' },
  { test: /does not support tools/i, reason: () => 'ollama model does not support tools',
    ko: '이 모델은 도구 호출을 지원하지 않습니다 — 도구 호출이 되는 모델(예: qwen3, llama3.1 계열)로 바꾸세요. 이 모델은 도구 없이 대화만 할 수 있습니다.' },
  { test: /does not support thinking/i, reason: () => 'ollama model does not support thinking',
    ko: '이 모델은 사고(thinking) 모드를 지원하지 않습니다 — effort를 off로 두거나 사고를 지원하는 모델을 쓰세요.' },
  { test: /does not support (?:image|vision)|image input is not supported/i, reason: () => 'ollama model does not support images',
    ko: '이 모델은 이미지 입력을 받지 않습니다 — 비전 모델을 쓰거나 이미지를 빼고 보내세요.' },
  { test: /model ['"]?[^'"\s]{1,200}['"]? not found|try pulling it first|pull model manifest/i, reason: () => 'ollama model not found (pull it first)',
    ko: '서버에 이 모델이 없습니다 — 서버에서 `ollama pull <모델>`로 받거나, 연결 화면에서 모델 목록을 새로고침해 다른 모델을 고르세요.' },
  { test: /llama runner process has terminated|runner process no longer running|llama runner process no longer running|unexpected server status/i, reason: () => 'ollama model runner stopped',
    ko: '모델 실행 프로세스가 중단됐습니다(메모리 부족·GPU 오류일 수 있음) — 서버 로그를 확인하고 더 작은 모델로 다시 시도하세요.' },
  { test: /server busy|maximum pending requests exceeded|too many concurrent requests/i, reason: () => 'ollama server busy',
    ko: 'Ollama 서버가 바쁩니다(대기 중인 요청이 한도를 넘음) — 잠시 뒤 다시 시도하세요. 동시에 돌리는 에이전트 수를 줄이면 됩니다.' },
  { test: /truncating input.{0,40}too long|exceeds? (?:the )?(?:available )?context (?:length|size|window)|context length exceeded/i, reason: () => 'ollama context window exceeded',
    ko: '입력이 모델의 컨텍스트 길이를 넘었습니다 — /compact로 대화를 요약하거나 컨텍스트가 더 큰 모델을 쓰세요.' },
  { test: /model is (?:still )?loading|loading model/i, reason: () => 'ollama model is loading',
    ko: '모델을 메모리에 올리는 중입니다 — 첫 요청은 오래 걸릴 수 있습니다. 잠시 뒤 다시 시도하세요.' },
];
/** The fixed-word reason of an Ollama failure in an error text, or undefined when the text names none. */
export function ollamaErrorReason(text: string): OllamaErrorReason | undefined {
  for (const row of rows) { const match = row.test.exec(text); if (match) return { reason: row.reason(match), ko: row.ko }; }
  return undefined;
}
const byReason: readonly { test: RegExp; ko: string }[] = [
  { test: /^ollama out of memory/, ko: rows[0]!.ko }, { test: /^ollama model does not support tools$/, ko: rows[2]!.ko },
  { test: /^ollama model does not support thinking$/, ko: rows[3]!.ko }, { test: /^ollama model does not support images$/, ko: rows[4]!.ko },
  { test: /^ollama model not found/, ko: rows[5]!.ko }, { test: /^ollama model runner stopped$/, ko: rows[6]!.ko },
  { test: /^ollama server busy$/, ko: rows[7]!.ko }, { test: /^ollama context window exceeded$/, ko: rows[8]!.ko }, { test: /^ollama model is loading$/, ko: rows[9]!.ko },
];
/** The Korean text of a reason `ollamaErrorReason` produced (read back on the host from the worker's classification), with its numbers. */
export function ollamaReasonKo(reason: string): string | undefined {
  const found = byReason.find(row => row.test.test(reason));
  if (!found) return undefined;
  const memory = /needs ([\d.]+) GiB, ([\d.]+) GiB free/.exec(reason);
  return memory ? found.ko.replace('메모리가 부족해', `메모리가 부족해(필요 ${memory[1]} GiB, 여유 ${memory[2]} GiB)`) : found.ko;
}
