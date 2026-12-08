import { name as bundleName } from '../package.json';

interface ClientRegistration {
  id: string;
  factory: () => { apply: () => void };
}

declare const window: {
  __ModuleLoader__: { load: (registration: ClientRegistration) => void };
};

/** DSH Web 加载客户端插件时调用的入口。 */
function apply(): void {}

window.__ModuleLoader__.load({
  id: bundleName,
  factory: () => ({ apply }),
});
