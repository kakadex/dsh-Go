// 酒馆网页的导航收紧：首次主帧加载之外，不再放行 about:blank/base URL；
// data: 与 about:srcdoc 文档（含子帧）永不加载。

// ignore_for_file: depend_on_referenced_packages

import 'package:dsh_app/tavern/tavern_islands.dart';
import 'package:dsh_app/tavern/tavern_settings.dart';
import 'package:dsh_app/ui/tavern/tavern_island.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:webview_flutter_platform_interface/webview_flutter_platform_interface.dart';

void main() {
  test('导航规则：只放行首次主帧加载，data: 与 about:srcdoc 永不加载', () {
    expect(tavernPageNavigation('about:blank', isMainFrame: true, firstLoad: true), TavernPageNavigation.allow);
    expect(tavernPageNavigation(tavernFrameBaseUrl, isMainFrame: true, firstLoad: true), TavernPageNavigation.allow);
    expect(tavernPageNavigation('about:blank', isMainFrame: true, firstLoad: false), TavernPageNavigation.block);
    expect(tavernPageNavigation(tavernFrameBaseUrl, isMainFrame: true, firstLoad: false), TavernPageNavigation.block);
    for (final url in ['data:text/html,<script>alert(1)</script>', 'about:srcdoc']) {
      for (final main in [true, false]) {
        for (final first in [true, false]) {
          expect(
            tavernPageNavigation(url, isMainFrame: main, firstLoad: first),
            TavernPageNavigation.block,
            reason: '$url main=$main first=$first',
          );
        }
      }
    }
    expect(
      tavernPageNavigation('https://example.com/', isMainFrame: true, firstLoad: true),
      TavernPageNavigation.external,
    );
    expect(
      tavernPageNavigation('https://example.com/', isMainFrame: false, firstLoad: false),
      TavernPageNavigation.allow,
    );
    expect(tavernPageNavigation('file:///etc/passwd', isMainFrame: true, firstLoad: true), TavernPageNavigation.block);
  });

  testWidgets('岛屿的真实导航回调：页面开始加载后不再放行 about:blank 与 data:', (tester) async {
    final platform = _Platform();
    WebViewPlatform.instance = platform;
    await tester.pumpWidget(
      ProviderScope(
        overrides: [tavernSettingsProvider.overrideWith(_Settings.new)],
        child: const MaterialApp(home: Scaffold(body: TavernHtmlIsland(html: '<p>x</p>'))),
      ),
    );
    await tester.pumpAndSettle();
    final controller = platform.controllers.single;
    final delegate = controller.delegate!;
    final request = delegate.onNavigationRequest!;
    expect(controller.baseUrls, [tavernFrameBaseUrl]);
    // 首次加载窗口内允许内置页面。
    expect(request(NavigationRequest(url: 'about:blank', isMainFrame: true)), NavigationDecision.navigate);
    expect(
      request(NavigationRequest(url: tavernFrameBaseUrl, isMainFrame: true)),
      NavigationDecision.navigate,
    );
    // 页面开始加载后窗口关闭：about:blank/base URL 也不再放行。
    delegate.onPageStarted?.call(tavernFrameBaseUrl);
    expect(request(NavigationRequest(url: 'about:blank', isMainFrame: true)), NavigationDecision.prevent);
    expect(
      request(NavigationRequest(url: tavernFrameBaseUrl, isMainFrame: true)),
      NavigationDecision.prevent,
    );
    // data: 与 about:srcdoc 的主帧、子帧都拒绝。
    for (final url in ['data:text/html,<script>alert(1)</script>', 'about:srcdoc']) {
      expect(request(NavigationRequest(url: url, isMainFrame: true)), NavigationDecision.prevent, reason: url);
      expect(request(NavigationRequest(url: url, isMainFrame: false)), NavigationDecision.prevent, reason: url);
    }
    // 主帧外链只交给外部浏览器，页面自身不离开。
    expect(
      request(NavigationRequest(url: 'https://example.com/', isMainFrame: true)),
      NavigationDecision.prevent,
    );
  });
}

class _Settings extends TavernSettingsController {
  @override
  TavernSettings build() => const TavernSettings(loaded: true);
}

class _Platform extends WebViewPlatform {
  final controllers = <_Controller>[];

  @override
  PlatformWebViewController createPlatformWebViewController(PlatformWebViewControllerCreationParams params) {
    final controller = _Controller(params);
    controllers.add(controller);
    return controller;
  }

  @override
  PlatformNavigationDelegate createPlatformNavigationDelegate(PlatformNavigationDelegateCreationParams params) =>
      _Navigation(params);

  @override
  PlatformWebViewWidget createPlatformWebViewWidget(PlatformWebViewWidgetCreationParams params) => _View(params);
}

class _Controller extends PlatformWebViewController {
  _Controller(super.params) : super.implementation();

  _Navigation? delegate;
  final baseUrls = <String?>[];

  @override
  Future<void> loadHtmlString(String html, {String? baseUrl}) async {
    baseUrls.add(baseUrl);
  }

  @override
  Future<void> setJavaScriptMode(JavaScriptMode javaScriptMode) async {}

  @override
  Future<void> setBackgroundColor(Color color) async {}

  @override
  Future<void> addJavaScriptChannel(JavaScriptChannelParams javaScriptChannelParams) async {}

  @override
  Future<void> setPlatformNavigationDelegate(PlatformNavigationDelegate handler) async {
    delegate = handler as _Navigation;
  }

  @override
  Future<void> runJavaScript(String javaScript) async {}

  @override
  Future<Object> runJavaScriptReturningResult(String javaScript) async => false;
}

class _Navigation extends PlatformNavigationDelegate {
  _Navigation(super.params) : super.implementation();

  NavigationRequestCallback? onNavigationRequest;
  PageEventCallback? onPageStarted;
  PageEventCallback? onPageFinished;

  @override
  Future<void> setOnNavigationRequest(NavigationRequestCallback callback) async {
    onNavigationRequest = callback;
  }

  @override
  Future<void> setOnPageStarted(PageEventCallback callback) async {
    onPageStarted = callback;
  }

  @override
  Future<void> setOnPageFinished(PageEventCallback callback) async {
    onPageFinished = callback;
  }
}

class _View extends PlatformWebViewWidget {
  _View(super.params) : super.implementation();

  @override
  Widget build(BuildContext context) => const SizedBox.expand();
}
