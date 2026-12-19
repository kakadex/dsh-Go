// Relay 端点域名解析策略：VPN 的 fake-IP DNS 把公网域名解析到 198.18.0.0/15
// 时必须放行；私网/回环结果与字面 IP 仍拒绝（字面 IP 在协议层拦下）。
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:dsh_remote/src/transport/relay_transport.dart';
import 'package:dsh_remote/src/transport/transport.dart';
import 'package:test/test.dart';

const _fakeHost = 'relay.example';
const _fakeEndpoint = 'wss://$_fakeHost/relay';

String _frame(String type, Map<String, Object?> payload) => jsonEncode({
  'v': 1,
  'id': 'f-$type',
  'type': type,
  'timestamp': DateTime.now().millisecondsSinceEpoch,
  'payload': payload,
});

Map<String, Object?> _ack() => {
  'protocol': 1,
  'serverVersion': 'test',
  'connectionSessionId': 'cs1',
  'heartbeatIntervalMs': 25000,
  'maxControlFrameBytes': 65536,
  'maxRelayFrameBytes': 262144,
  'capabilities': ['transport.relay', 'transport.relay.attach'],
};

/// 本机 Control 握手后走到 `connect.accepted` 的 `_attach`；域名端点的数据连接
/// 由 connector 替身记录后失败，因此错误文本能区分「端点被拒」和「端点放行」。
Future<({RemoteTransportException error, List<String> resolvedHosts, List<Uri> dataAttempts})> _attachError({
  required String relayEndpoint,
  required Future<List<InternetAddress>> Function(String host) resolver,
}) async {
  final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
  final resolvedHosts = <String>[];
  final dataAttempts = <Uri>[];
  try {
    server.listen((request) async {
      final ws = await WebSocketTransformer.upgrade(request);
      ws.listen((raw) {
        final type = (jsonDecode(raw as String) as Map<String, Object?>)['type'];
        if (type == 'hello') {
          ws.add(_frame('hello.ack', _ack()));
        } else if (type == 'connect.request') {
          ws.add(
            _frame('connect.accepted', {
              'connectionId': 'c1',
              'relayEndpoint': relayEndpoint,
              'relayTicket': 'dshrt.payload.signature',
              'relayNodeId': 'relay-1',
              'relayEpoch': 4,
            }),
          );
        }
      });
    });
    try {
      final transport = await RelayTransport.connect(
        url: Uri.parse('ws://127.0.0.1:${server.port}/ws/v1/connect'),
        deviceId: 'phone',
        accessToken: 'token',
        hostDeviceId: 'host',
        timeout: const Duration(seconds: 5),
        connector: (url, timeout) {
          if (url.host == '127.0.0.1') return WebSocket.connect(url.toString());
          dataAttempts.add(url);
          return Future<WebSocket>.error(const SocketException('synthetic data socket failure'));
        },
        resolveHost: (host) {
          resolvedHosts.add(host);
          return resolver(host);
        },
      );
      await transport.close();
      fail('connected unexpectedly');
    } on RemoteTransportException catch (error) {
      return (error: error, resolvedHosts: resolvedHosts, dataAttempts: dataAttempts);
    }
  } finally {
    await server.close(force: true);
  }
}

Future<List<InternetAddress>> _one(String address) async => [InternetAddress(address)];

void main() {
  test('VPN fake-IP 的 DNS 结果 198.18.0.7 被放行到数据连接', () async {
    final out = await _attachError(relayEndpoint: _fakeEndpoint, resolver: (_) => _one('198.18.0.7'));
    expect(out.error.code, 'CONNECTION_FAILED');
    expect(out.error.message, 'Relay data socket failed.');
    expect(out.resolvedHosts, [_fakeHost]);
    expect(out.dataAttempts, [Uri.parse(_fakeEndpoint)]);
  });

  test('198.18.0.0/15 的两个边界地址都按 fake-IP 放行', () async {
    for (final address in ['198.18.0.0', '198.19.255.255']) {
      final out = await _attachError(relayEndpoint: _fakeEndpoint, resolver: (_) => _one(address));
      expect(out.error.message, 'Relay data socket failed.', reason: address);
      expect(out.dataAttempts, hasLength(1), reason: address);
    }
  });

  test('范围外邻居 198.17.255.255、198.20.0.1 与普通公网结果照常放行', () async {
    for (final address in ['198.17.255.255', '198.20.0.1', '106.54.25.233']) {
      final out = await _attachError(relayEndpoint: _fakeEndpoint, resolver: (_) => _one(address));
      expect(out.error.message, 'Relay data socket failed.', reason: address);
      expect(out.dataAttempts, hasLength(1), reason: address);
    }
  });

  test('DNS 私网/回环结果仍拒绝且不尝试数据连接', () async {
    for (final address in [
      '10.0.0.1',
      '127.0.0.1',
      '192.168.1.1',
      '172.16.0.1',
      '169.254.0.1',
      '100.64.0.1',
      '0.0.0.0',
    ]) {
      final out = await _attachError(relayEndpoint: _fakeEndpoint, resolver: (_) => _one(address));
      expect(out.error.code, 'CONNECTION_FAILED', reason: address);
      expect(out.error.message, 'Relay endpoint is not allowed.', reason: address);
      expect(out.dataAttempts, isEmpty, reason: address);
    }
  });

  test('DNS 返回的地址只要有一个是私网就拒绝', () async {
    final out = await _attachError(
      relayEndpoint: _fakeEndpoint,
      resolver: (_) async => [InternetAddress('198.18.0.7'), InternetAddress('10.0.0.1')],
    );
    expect(out.error.message, 'Relay endpoint is not allowed.');
    expect(out.dataAttempts, isEmpty);
  });

  test('字面 198.18.0.7 的 relayEndpoint 在协议层被拒绝，从不尝试数据连接', () async {
    final out = await _attachError(
      relayEndpoint: 'wss://198.18.0.7/relay',
      resolver: (_) => fail('literal endpoint must not reach DNS'),
    );
    expect(out.error.code, 'PROTOCOL_MISMATCH');
    expect(out.error.message, 'relayEndpoint must not target a private address.');
    expect(out.resolvedHosts, isEmpty);
    expect(out.dataAttempts, isEmpty);
  });
}
