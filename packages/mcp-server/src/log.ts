/**
 * stdio MCP 서버에서 stdout은 JSON-RPC 전용이다. 로그는 반드시 stderr로만 출력한다.
 */
export function log(message: string): void {
  process.stderr.write(`[maple-auction-mcp] ${message}\n`);
}
