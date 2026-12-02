# Show another trace in an embedded viewer

A page that embeds the viewer can show another trace in the same iframe without loading the viewer again, which is much quicker than changing the iframe's `src`. Post it a `trace-viewer:load` message with the new trace's query parameters as `search`:

```ts
const search = new URLSearchParams({
	traceSource: "https://api.example.com/v1/{traceId}",
	traceToken: token,
	compareSource: "https://api.example.com/v1/{passingTraceId}",
	compareToken: compareToken,
	compareLabel: "Last passing run",
});
search.append("highlight", "span:0af7651916cd43dd~label:Failed here");

iframe.contentWindow.postMessage(
	{ type: "trace-viewer:load", search: search.toString() },
	"https://trace.endform.dev",
);
```

The message replaces the trace on show, its comparison and its highlights, read just as from the URL: `traceSource`, `traceToken`, `compareSource`, `compareToken`, `compareLabel` and `highlight`. One it leaves out is gone, so a message without `compareSource` shows the trace without a comparison. Other parameters, such as `view`, `panels`, `action` and `theme`, are ignored: how the viewer looks stays as the URL it was opened with set it. A message without a `traceSource` is ignored too.

The viewer writes the new parameters to its URL, replacing its history entry rather than adding one, so the embedding page's back button doesn't step through traces. It only takes the message from the page embedding it. Name the viewer's origin as the target, as above, since the message holds tokens.

Post it after the iframe's `load` event: the viewer is listening by then. A message sent earlier can be lost.

A viewer in a [sandboxed iframe](../README.md#embed-in-a-sandboxed-iframe) has to be sent the message with `"*"` as its target, as no origin matches its `null` one.
