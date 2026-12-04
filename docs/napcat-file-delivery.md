# NapCat ordinary-file transport review

Status: native `send_msg` file route selected under integration contract v0.2;
plugin guards implemented, pending main-thread integration and activation.
No live QQ file was sent. Existing plugin packages and accounts are unchanged.

## Provisioned implementation evidence

The provisioned `runtime/napcat/shell/napcat.mjs` registers both standalone upload actions:

| Action | Parameters | Successful data |
| --- | --- | --- |
| `upload_group_file` | `group_id`, `file`, `name`; vendor also allows optional folder fields | `{file_id: string \| null}` |
| `upload_private_file` | `user_id`, `file`, `name` | `{file_id: string \| null}` |

The action implementations call `sendMsgWithOb11UniqueId`, but return the native file UUID, not that message's ID. An upload receipt must therefore never be projected as `message_id`, a quote target, or recipient-read evidence. A null file ID is an uncertain result after possible side effects; it does not authorize automatic resend.

The same provisioned implementation also supports a native file segment through ordinary `send_msg`, `send_group_msg`, and `send_private_msg`:

```json
{
  "message_type": "private",
  "user_id": "123456",
  "message": [{"type":"file","data":{"file":"file:///verified/archive.bin","name":"report.txt"}}]
}
```

Evidence in that vendor source:

- `ze.file` is the literal `file` message type.
- The `[ze.file]` converter calls `handleOb11FileLikeMessage`, then `createValidSendFileElement`.
- `handleOb11FileLikeMessage` accepts the file location and preserves `data.name` as the outgoing filename.
- `Dy.check` rejects a mixture of forwarded nodes and ordinary segments; it does not reject file/text/reply combinations.
- `Dy.base_handle` resolves the private/group peer, converts the complete segment array, and returns `{message_id: ...id}` from `sendMsgWithOb11UniqueId`.

`tests/napcat-file-actions.test.mjs` executes these exact provisioned controller/converter methods against isolated native-send stubs for group and private messages. It verifies filename preservation, ordered reply/text/file conversion and the standard message ID. It does not prove actual QQ acceptance of all mixed messages, friend/temporary-session eligibility, file delivery, or recipient reads. If the vendor runtime has not been provisioned, those source-contract checks are explicitly skipped.

## Selected route and validation boundary

Use the existing `send_msg` native file segment: this retains the normal message receipt and avoids two new Host actions and standalone-upload receipt translation. Standalone upload actions are not added to the plugin whitelist or Host action admission.

The renderer supplies only attachment IDs under the composer integration contract. The server resolves same-conversation archived files, verifies their bytes/path/lifetime, and constructs the transport. A renderer-provided path or URL is never an authorized transport input.

Initial local-file transport should be limited to a trusted, same-machine NapCat with access to the archived file. A loopback URL alone does not prove that a Docker or remote-process filesystem shares the same path. Remote transports need a separately verified transfer method; passing a SUNA-local path, fetching an arbitrary public URL, or embedding a large Base64 body is not a substitute. WebUI still has its existing 100 KiB JSON boundary.

The plugin requires a bounded native segment array and a single private/group recipient, snapshots plain JSON data before asynchronous checks, and accepts file data with exactly `file` and `name`. The file must be a canonical local `file://` URL without host, query, fragment, control characters or backslashes. Names cannot contain path separators or control characters. Arbitrary renderer/model paths remain prohibited: plugin shape validation does not replace the server's same-conversation archive authorization, role binding, file-byte verification and lifetime checks.

Before dispatch, the server validates the full attachment bundle, target and explicit quote. The plugin rejects non-loopback transport before dispatch, then rechecks online account identity and connection generation. A manual composer bundle remains one persisted Message and one native request, preserving reply/text/file segment order. Existing Agent multi-dialog behavior is unchanged.

After dispatch, transport exceptions, malformed/missing receipts or a changed connection generation produce `NAPCAT_FILE_DELIVERY_UNCERTAIN` with `deliveryUncertain:true`. A standard `message_id` is required; `file_id` never substitutes for it. An explicit failed platform status/retcode is sanitized to `NAPCAT_ACTION_FAILED_<number>`. The plugin never retries a send. Timeout, unknown or partial delivery retains the original request identity for read-only receipt reconciliation; a new delivery attempt requires explicit user action under the shared receipt contract.

Isolated adapter tests cover HTTP/WebUI success, file shape/path rejection, remote transport, offline/switched account, stop during preflight or after dispatch, mutable caller input, sanitized failures and uncertain receipts. Vendor source tests cover private/group conversion. Neither test class proves real QQ mixed-file acceptance, recipient delivery or reads. No instance was started, stopped or reloaded for this work.

For any selected route, distinguish:

1. Unsupported/pre-dispatch rejection: no external operation occurred.
2. A valid platform receipt: accepted/delivered under the selected action's actual contract.
3. A dispatched request with unknown result: retain request identity, show uncertainty and require receipt reconciliation rather than blind resend.

## File ownership

Channel owner may modify only `plugins/channels/napcat/index.mjs`, the new file-action tests and this document after the transport decision. Host action admission, router attachment resolution and capability projection belong to the media/technical owner. Book, desktop, server, renderer types, plugin versioning and release activation remain with their separately assigned owners.
