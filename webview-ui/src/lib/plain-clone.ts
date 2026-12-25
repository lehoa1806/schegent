/**
 * Copy reactive Svelte `$state` proxies or plain data into detached plain JSON data
 * that `vscode.postMessage` / `structuredClone` can always transmit.
 *
 * Going through JSON also drops keys whose value is `undefined`, matching wire contracts
 * where absent optional fields mean "cleared / inherit".
 */
export function plainClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
