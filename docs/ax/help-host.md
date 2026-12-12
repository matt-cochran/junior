# Optional remote help for Junior

Start with an operator-selected approved bundle. `junior operations help --help-bundle /absolute/local.json` searches it from the CLI. `junior operations serve --help-bundle /absolute/local.json` exposes the same search as `junior.help.search` over MCP stdio. A server with a hosted playbook bundle can use that bundle for its local guidance.

To prefer approved remote guidance, set `JUNIOR_HELP_HOST_MODULE` to an absolute path to a trusted startup module that exports `async function loadApprovedHelp(signal)`. The module selects the source and owns any credentials. It returns the decoded Jevitate approved catalog or AX playbook companion, uses the supplied AbortSignal to cancel I/O, and has five seconds per search to respond. MCP clients supply only search fields.

Junior validates remote bundle version, capabilities and approval hashes. If the provider times out, throws, or supplies an invalid bundle, help returns the local approved entries with a generic offline warning. An invalid startup module path or missing export is a configuration error. Remote guidance does not grant permission or replace the locally configured execution bundle.
