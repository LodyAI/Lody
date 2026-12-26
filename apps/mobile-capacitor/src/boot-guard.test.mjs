import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

// Execute the actual inline entry, without React, Capacitor packages or a bundle.
const html = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];

function element(tag = 'div') {
  return {
    tag,
    style: {},
    children: [],
    listeners: {},
    textContent: '',
    disabled: false,
    setAttribute() {},
    addEventListener(name, listener) {
      this.listeners[name] = listener;
    },
    appendChild(child) {
      this.children.push(child);
    },
    set innerHTML(value) {
      this.children = [];
    },
  };
}

function boot({
  native = true,
  plugin,
  storageThrows = false,
  confirmed = true,
  navigator = {},
  storedLanguage = null,
} = {}) {
  const root = element();
  root.querySelector = () => root.children.find((child) => child.className === 'bf-actions');
  const timers = new Map();
  const context = {
    document: { getElementById: () => root, createElement: element, body: element() },
    URL,
    navigator,
    localStorage: {
      getItem(key) {
        if (storageThrows) throw Error('WebKit unavailable');
        return key === 'lody-language' ? storedLanguage : 'install-before-reset';
      },
    },
    location: { reload() {} },
    Capacitor: { isNativePlatform: () => native, Plugins: { LodyNativeReset: plugin } },
    confirm: () => confirmed,
    addEventListener() {},
    setTimeout(fn, delay) {
      timers.set(delay, fn);
      return delay;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
  };
  context.window = context;
  vm.runInNewContext(script, context);
  return { context, root, timers };
}

function buttons(root) {
  return root.children.flatMap((child) => (child.tag === 'button' ? [child] : buttons(child)));
}

for (const config of [{ native: false, plugin: {} }, { native: true }]) {
  void test(`does not advertise reset on ${config.native ? 'an old shell' : 'web'}`, () => {
    const { context, root, timers } = boot(config);
    assert.equal(context.__LODY_NATIVE_RESET__, undefined);
    timers.get(25000)();
    assert.equal(
      buttons(root).some((b) => b.textContent === 'Reset app data'),
      false
    );
  });
}

void test('the bundle-less fallback speaks the stored product language, else the WebView language', () => {
  const textOf = (root) => {
    const texts = [];
    const walk = (node) => {
      if (node.textContent) texts.push(node.textContent);
      node.children.forEach(walk);
    };
    walk(root);
    return texts;
  };

  // First run on a Traditional Chinese device: no stored choice yet.
  const taiwan = boot({ plugin: { resetAllData() {} }, navigator: { language: 'zh-TW' } });
  taiwan.timers.get(25000)();
  assert.ok(textOf(taiwan.root).includes('Lody 無法啟動'));
  assert.ok(buttons(taiwan.root).some((b) => b.textContent === '重設應用程式資料'));
  assert.ok(buttons(taiwan.root).some((b) => b.textContent === '不載入外掛並重新載入'));

  // The product setting (stored as JSON) wins over the device language.
  const chosen = boot({
    plugin: { resetAllData() {} },
    navigator: { language: 'zh-TW', languages: ['zh-TW'] },
    storedLanguage: '"fr"',
  });
  chosen.timers.get(25000)();
  assert.ok(textOf(chosen.root).includes('Lody n’a pas pu démarrer'));
  assert.ok(buttons(chosen.root).some((b) => b.textContent === 'Copier l’erreur'));

  // An unsupported device language falls through its list, then to English.
  const dutch = boot({
    native: false,
    navigator: { language: 'nl-NL', languages: ['nl', 'ja-JP'] },
  });
  dutch.timers.get(25000)();
  assert.ok(textOf(dutch.root).includes('Lody を起動できませんでした'));
  const unknown = boot({ native: false, navigator: { language: 'nl-NL' } });
  unknown.timers.get(25000)();
  assert.ok(textOf(unknown.root).includes('Lody could not start'));
});

void test('bridge preserves rejection for renderer fallback and passes only the diagnostic ID', async () => {
  const failure = Error('native failed');
  let options;
  const { context } = boot({
    plugin: {
      resetAllData(value) {
        options = value;
        return Promise.reject(failure);
      },
    },
  });
  assert.equal(context.__LODY_NATIVE_RESET__.version, 1);
  await assert.rejects(context.__LODY_NATIVE_RESET__.resetAllData(), (error) => error === failure);
  assert.deepEqual(JSON.parse(JSON.stringify(options)), { installId: 'install-before-reset' });
});

void test('native reset remains usable when WebKit localStorage cannot open', async () => {
  let reset = false;
  const { context } = boot({
    storageThrows: true,
    plugin: {
      async resetAllData() {
        reset = true;
      },
    },
  });
  await context.__LODY_NATIVE_RESET__.resetAllData();
  assert.equal(reset, true);
});

void test('watchdog offers reset without the bundle, confirms and permits retry on rejection', async () => {
  let attempts = 0;
  const { context, root, timers } = boot({
    plugin: {
      async resetAllData() {
        attempts++;
        throw Error('failure');
      },
    },
  });
  timers.get(25000)();
  const reset = buttons(root).find((b) => b.textContent === 'Reset app data');
  assert.ok(reset);
  context.confirm = () => false;
  await reset.listeners.click();
  assert.equal(attempts, 0);
  context.confirm = () => true;
  const pending = reset.listeners.click();
  assert.equal(reset.disabled, true);
  await pending;
  assert.equal(reset.disabled, false);
  assert.equal(reset.textContent, 'Reset failed — try again');
  await reset.listeners.click();
  assert.equal(attempts, 2);
});

void test('styled boot renderer also receives the reset action; throwing renderer falls back', () => {
  for (const throws of [false, true]) {
    const { context, root } = boot({ plugin: { resetAllData() {} } });
    context.__LODY_BOOT__.render = () => {
      if (throws) throw Error('render failed');
      const row = element();
      row.className = 'bf-actions';
      root.appendChild(row);
    };
    context.__LODY_BOOT__.fail(Error('boot failed'));
    assert.equal(buttons(root).filter((b) => b.textContent === 'Reset app data').length, 1);
    if (!throws)
      assert.equal(
        buttons(root).find((button) => button.textContent === 'Reset app data').className,
        'bf-button bf-secondary'
      );
  }
});

void test('pending native navigation keeps reset disabled and native diagnostic ID wins', async () => {
  let invoked;
  let options;
  const nativeInvoked = new Promise((resolve) => {
    invoked = resolve;
  });
  const { context, root, timers } = boot({
    plugin: {
      resetAllData(value) {
        options = value;
        invoked();
        return new Promise(() => {});
      },
    },
  });
  context.__LODY_APP_INFO__ = { install_id: 'native-install' };
  timers.get(25000)();
  const reset = buttons(root).find((b) => b.textContent === 'Reset app data');
  void reset.listeners.click();
  await nativeInvoked;
  assert.equal(options.installId, 'native-install');
  assert.equal(reset.disabled, true);
});

void test('pre-React failure beacon excludes an error name carrying private metadata', async () => {
  const { default: ts } = await import('typescript');
  const source = ts.transpileModule(
    readFileSync(new URL('./boot-failure-mobile.ts', import.meta.url), 'utf8'),
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }
  ).outputText;
  const beacons = [];
  let sharing = true;
  let visibleError;
  const context = vm.createContext({
    Error,
    Blob,
    crypto: globalThis.crypto,
    navigator: {
      onLine: true,
      sendBeacon(_url, body) {
        beacons.push(body);
        return true;
      },
    },
    window: { __LODY_APP_INFO__: { install_id: 'synthetic-install' } },
  });
  const exports = {
    '@capacitor/device': { Device: {} },
    '@capacitor/core': { Capacitor: { getPlatform: () => 'ios' } },
    '@capacitor/app': { App: {} },
    '@lody/components/lib/boot-failure': {
      usageSharingAllowed: () => sharing,
      resolveBootFailureLanguage: () => 'en',
      renderBootFailure(_root, error) {
        visibleError = error;
      },
    },
    '@lody/components/lib/native-app-info': { updateNativeAppInfo() {} },
  };
  let platformEnv = 'cloud';
  const module = new vm.SourceTextModule(source, {
    context,
    initializeImportMeta(meta) {
      meta.env = {
        MODE: 'test',
        get VITE_LODY_PLATFORM() {
          return platformEnv;
        },
        VITE_PUBLIC_POSTHOG_KEY: 'synthetic-key',
        VITE_PUBLIC_POSTHOG_HOST: 'http://127.0.0.1',
      };
    },
  });
  await module.link((specifier) => {
    const values = exports[specifier];
    if (!values) throw new Error(`unexpected import ${specifier}`);
    return new vm.SyntheticModule(
      Object.keys(values),
      function () {
        for (const [key, value] of Object.entries(values)) this.setExport(key, value);
      },
      { context }
    );
  });
  await module.evaluate();
  const error = new Error('PRIVATE_DRAFT_CONTENT');
  error.name = 'PRIVATE_ATTACHMENT_NAME';
  error.stack = 'PRIVATE_REPO_PATH';
  module.namespace.showMobileBootFailure({}, error);
  assert.equal(beacons.length, 1);
  const wire = await beacons[0].text();
  assert.equal(wire.includes('PRIVATE_'), false);
  assert.deepEqual(JSON.parse(wire).properties, {
    $process_person_profile: false,
    platform: 'mobile',
  });
  assert.equal(visibleError, error, 'local copyable diagnostics retain the original');
  sharing = false;
  module.namespace.showMobileBootFailure({}, error);
  assert.equal(beacons.length, 1);
  sharing = true;
  platformEnv = 'local';
  module.namespace.showMobileBootFailure({}, error);
  assert.equal(beacons.length, 1);
});

void test('reopens the same workspace route without plugin activation or resetting native data', () => {
  const { context, root, timers } = boot();
  let destination;
  context.location = {
    href: 'capacitor://localhost/workspace/session?tab=chat#latest',
    replace(url) {
      destination = url;
    },
  };
  timers.get(25000)();
  buttons(root)
    .find((b) => b.textContent === 'Reload without plugins')
    .listeners.click();
  assert.equal(destination, 'capacitor://localhost/workspace/session?tab=chat&safeMode=1#latest');
});

void test('hard timeout routes through __LODY_BOOT__.fail and preserves message with WebKit stack', () => {
  const { context, root, timers } = boot();
  const reported = [];
  const origFail = context.__LODY_BOOT__.fail.bind(context.__LODY_BOOT__);
  context.__LODY_BOOT__.fail = (err) => {
    reported.push(err);
    if (err && typeof err === 'object') err.stack = '@capacitor://localhost:290:41';
    return origFail(err);
  };
  timers.get(25000)();
  assert.equal(reported.length, 1);
  assert.match(reported[0].message, /did not finish loading in time/);
  const pre = root.children
    .flatMap((child) => child.children ?? [])
    .find((child) => child.tag === 'pre');
  assert.ok(pre);
  assert.ok(pre.textContent.includes('Error: Lody did not finish loading in time. Please reload.'));
  assert.ok(pre.textContent.includes('@capacitor://localhost:290:41'));
});
