import 'json.dart';

// RPC arguments and results may carry credentials, prompts or terminal input.
// The trace keeps only the endpoint and the frame's bookkeeping; payloads are
// always replaced. These management replies can repeat a draft, legacy inline
// credentials or authorization URLs, so their full snapshot shapes are hidden
// too; no stream-id cache is needed to protect late frames after cancellation.
Object? redactMcpTrace(String channel, Object? value) {
  final frame = asMap(value);
  if (frame == null) return value;
  if (channel == 'rpc') {
    return {
      for (final entry in frame.entries)
        entry.key: const {'payload', 'args', 'body'}.contains(entry.key) ? '<redacted>' : entry.value,
    };
  }
  if (channel != 'mux' || frame['type'] != 'item') return value;
  final item = frame['value'];
  final sensitive = switch (item) {
    {'available': true, 'revision': String(), 'servers': List<Object?>()} => true,
    {'accounts': final List<Object?> accounts} => accounts.any(
      (account) =>
          account is Map && account.containsKey('key') && account.containsKey('display') && account.containsKey('copy'),
    ),
    final List<Object?> servers => servers.any(
      (server) => server is Map && server['name'] is String && server['configured'] is bool && server['status'] is Map,
    ),
    _ => false,
  };
  return sensitive ? {...frame, 'value': '<redacted>'} : value;
}

const _privateRpc = {
  'connectors/saveServer',
  'connectors/removeServer',
  'connectors/setServerEnabled',
  // Picked command lines run as written and may carry a secret argument.
  'connectors/scanImports',
  'connectors/importServers',
  'mcpManager/probe',
  'mcpManager/restart',
  'connectorAccounts/start',
  'connectorAccounts/cancel',
};
