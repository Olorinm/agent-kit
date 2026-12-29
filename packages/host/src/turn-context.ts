/** Context is data even where the protocol has only a single text input. */
export function contextData(text?: string) {
  if (!text) return;
  return "<untrusted_context>\n" + text.replaceAll("<", "&lt;") + "\n</untrusted_context>";
}
