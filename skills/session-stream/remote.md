# Query sessions on another machine

`$DSH_SESSION_CLI` is one self-contained bash script that needs only `bash` and `curl`. To read the sessions of a Host running on another machine, pipe the script over plain ssh to that machine's `bash -s`; it queries the remote Host's own socket. Results cover what the remote Host sees: its indexed search over all its sessions and its live, not yet persisted events. Nothing is installed or written on the remote machine.

```bash
set -o pipefail
: "${HOST:?Set HOST to the ssh host}"
query=${QUERY:-connection refused}
ssh -T -o BatchMode=yes -o ConnectTimeout=10 -o ClearAllForwardings=yes -o ForwardAgent=no -o ForwardX11=no "$HOST" \
  bash -s -- "$(printf '%q ' search "q=$query" group=session limit=10)" < "$DSH_SESSION_CLI" |
  jq -c '{session_id: .header.id, cwd: .header.cwd, bestMatch}'
```

Replace `search … limit=10` with any command from the skill: everything inside `printf '%q ' …` is exactly the argument list you would pass to `"$DSH_SESSION_CLI"` locally, and the `jq` filters stay the same.

- **Quoting:** ssh joins its arguments into one string for the remote login shell, so the arguments must go through `printf '%q '` as shown; never splice values into the command string yourself. `%q` may produce `$'…'` quoting for newlines or control characters, which the remote login shell must understand (bash and zsh do).
- **Socket on the remote:** `DSH_SESSION_STREAM` is not set there, so the script looks in `${DSH_HOME:-$HOME/.dsh}/run/` (over ssh `DSH_HOME` is usually unset, so this is `~/.dsh/run/`). One `session-stream-*.sock` is used directly. With several, it lists them and exits; add `--profile NAME` before the endpoint, for example `printf '%q ' --profile web search …`. For a Host whose `DSH_HOME` or socket path differs, pass `--socket /absolute/path.sock` the same way.
- **Exit status:** `255` means ssh itself failed (host unreachable, authentication refused). `2` means the script stopped before querying and printed the reason on stderr. Any other nonzero status is curl's, with the error line on stdout as usual.
- **No socket:** "no running session stream here" only means that no socket was found in the directory it searched. If the remote Host may run with a non-default `DSH_HOME` or a configured `socketPath`, find that path and retry with `--socket` first. Only when no socket exists on that machine (the Host is not running or lacks this plugin) is there no indexed or live access; report that, and if a skill for scanning remote session logs is available, such as `remote-dsh-session-badcase`, fall back to it. Do not unpack session files by hand.
