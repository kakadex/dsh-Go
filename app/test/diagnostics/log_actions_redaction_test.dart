// 引擎日志的复制/分享：即使行没经过原生 live ring，导出前也会完整脱敏。

import 'package:dsh_app/ui/engine/log_view.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  test('joined masks Bearer credentials, provider keys and private-key blocks', () {
    final bearer = 'SYNTHETIC' + '_BEARER_VALUE';
    final sk = 'sk-' + 'SYNTHETIC' + '1234567890' + 'abcdefghij';
    final body = 'SYNTHETIC' + '_PRIVATE_MATERIAL';
    final joined = LogActions.joined([
      '\x1B[32mAuthorization: Bearer $bearer\x1B[0m',
      'key=$sk',
      '-----BEGIN PRIVATE KEY-----',
      body,
      '-----END PRIVATE KEY-----',
      '普通日志 ok',
    ]);
    expect(
      joined,
      [
        'Authorization: Bearer •••',
        'key=sk-•••',
        '-----BEGIN PRIVATE KEY-----',
        '•••',
        '-----END PRIVATE KEY-----',
        '普通日志 ok',
      ].join('\n'),
    );
    expect(joined, isNot(contains(bearer)));
    expect(joined, isNot(contains('ETIC1234567890')));
    expect(joined, isNot(contains(body)));
  });

  test('joined leaves ordinary lines alone and handles an empty list', () {
    expect(LogActions.joined(['[gateway] listening on 127.0.0.1:3080', 'done']),
        '[gateway] listening on 127.0.0.1:3080\ndone');
    expect(LogActions.joined(const []), isEmpty);
  });
}
