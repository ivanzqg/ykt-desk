import { BrowserCore, loginUrl, validatePageUrl } from '../app/browser-core.mjs';

export const TAB_GROUP_TITLE = '雨课堂学习台';
export const TAB_GROUP_COLOR = 'green';

export class TabGroupManager {
  constructor(api = globalThis.chrome) {
    this.api = api;
    this.groupId = null;
    this.loaded = false;
    this.chain = Promise.resolve();
  }
  async restore() {
    if (this.loaded) return this.groupId;
    this.loaded = true;
    try {
      const {tabGroupId} = await this.api.storage.session.get('tabGroupId');
      if (Number.isInteger(tabGroupId)) this.groupId = tabGroupId;
    } catch {}
    return this.groupId;
  }
  async persist(groupId) {
    this.groupId = groupId;
    await this.api.storage.session.set({tabGroupId:groupId}).catch(() => {});
  }
  async reset() {
    await this.persist(null);
  }
  async existingGroup(windowId) {
    await this.restore();
    if (Number.isInteger(this.groupId)) {
      if (typeof this.api.tabGroups?.get === 'function') {
        try {
          const group = await this.api.tabGroups.get(this.groupId);
          if (group && (windowId === undefined || group.windowId === windowId)) return group;
        } catch {
          await this.persist(null);
        }
      } else {
        return {id:this.groupId, windowId};
      }
    }
    if (typeof this.api.tabGroups?.query === 'function') {
      try {
        const query = windowId === undefined ? {title:TAB_GROUP_TITLE} : {title:TAB_GROUP_TITLE, windowId};
        const groups = await this.api.tabGroups.query(query);
        if (groups?.[0]) {
          await this.persist(groups[0].id);
          return groups[0];
        }
      } catch {}
    }
    return null;
  }
  async targetWindowId() {
    const group = await this.existingGroup();
    return Number.isInteger(group?.windowId) ? group.windowId : undefined;
  }
  addTab(tab) {
    const run = async () => {
      if (!Number.isInteger(tab?.id) || typeof this.api.tabs?.group !== 'function') return null;
      const existing = await this.existingGroup(tab.windowId);
      let groupId = null;
      if (existing) {
        try {
          groupId = await this.api.tabs.group({tabIds:tab.id, groupId:existing.id});
        } catch {
          if (this.groupId === existing.id) await this.persist(null);
        }
      }
      if (!Number.isInteger(groupId)) {
        const options = Number.isInteger(tab.windowId)
          ? {tabIds:tab.id, createProperties:{windowId:tab.windowId}}
          : {tabIds:tab.id};
        groupId = await this.api.tabs.group(options);
      }
      await this.persist(groupId);
      if (typeof this.api.tabGroups?.update === 'function') {
        await this.api.tabGroups.update(groupId, {title:TAB_GROUP_TITLE, color:TAB_GROUP_COLOR}).catch(() => {});
      }
      return groupId;
    };
    const next = this.chain.catch(() => {}).then(run);
    this.chain = next.catch(() => {});
    return next;
  }
}

// Chrome 118+ keeps an MV3 service worker alive while a debugger session is active.
// All debug targets are tabs created by this extension; login tabs remain ordinary tabs.
export class ChromeTransport {
  constructor(api = globalThis.chrome, onLost = () => {}, groups = new TabGroupManager(api)) {
    this.api = api;
    this.onLost = onLost;
    this.groups = groups;
    this.owned = new Map();
    this.attached = new Set();
    this.lostTabs = new Set();
    this.connected = true;
    this.saveChain = Promise.resolve();
    this.detachListener = ({tabId}, reason) => this.lost(tabId, reason);
    this.removeListener = tabId => this.lost(tabId, 'tab_closed');
    api.debugger.onDetach.addListener(this.detachListener);
    api.tabs.onRemoved.addListener(this.removeListener);
  }
  save() {
    const ownedTabs = [...this.owned.values()];
    this.saveChain = this.saveChain.catch(() => {}).then(() => this.api.storage.session.set({ownedTabs}));
    return this.saveChain;
  }
  lost(tabId, reason) {
    if (!this.owned.has(tabId) || this.lostTabs.has(tabId)) return;
    this.lostTabs.add(tabId);
    this.attached.delete(tabId);
    this.onLost(tabId, reason);
  }
  async create(url, background, muted = false) {
    validatePageUrl(url);
    const windowId = await this.groups?.targetWindowId().catch(() => undefined);
    let tab;
    try {
      tab = await this.api.tabs.create(windowId === undefined ? {url, active:!background} : {url, active:!background, windowId});
    } catch (error) {
      if (windowId === undefined) throw error;
      await this.groups?.reset();
      tab = await this.api.tabs.create({url, active:!background});
    }
    this.owned.set(tab.id, {tabId:tab.id, url});
    try {
      await this.save();
      await this.groups?.addTab(tab).catch(() => {});
      await this.api.tabs.update(tab.id, {autoDiscardable:false, muted});
      await this.api.debugger.attach({tabId:tab.id}, '1.3');
      this.attached.add(tab.id);
      await this.call('Runtime.enable', {}, tab.id);
      if (background) {
        try { await this.call('Emulation.setFocusEmulationEnabled', {enabled:true}, tab.id); }
        catch { throw new Error('当前 Chrome 不支持插件后台焦点仿真，请升级 Chrome 或选择前台播放'); }
      }
      return {targetId:String(tab.id), sessionId:tab.id};
    } catch (error) {
      await this.closeTab(tab.id);
      throw error;
    }
  }
  async call(method, params = {}, tabId) {
    if (!this.connected || !this.attached.has(tabId)) throw new Error('插件与雨课堂标签的连接已断开，请重新连接');
    const tab = await this.api.tabs.get(tabId);
    validatePageUrl(tab.pendingUrl || tab.url);
    if (method === 'Page.bringToFront') {
      await this.api.tabs.update(tabId, {active:true});
      await this.api.windows.update(tab.windowId, {focused:true});
      return {};
    }
    if (method === 'Page.navigate') {
      validatePageUrl(params.url);
      this.owned.set(tabId, {tabId, url:params.url});
      await this.save();
    }
    return this.api.debugger.sendCommand({tabId}, method, params);
  }
  async closeTab(tabId) {
    const owned = this.owned.has(tabId);
    const attached = this.attached.delete(tabId);
    this.owned.delete(tabId);
    this.lostTabs.delete(tabId);
    if (attached) await this.api.debugger.detach({tabId}).catch(() => {});
    if (owned) {
      // If the user navigated an owned tab to another site, leave that tab alone.
      try { const tab = await this.api.tabs.get(tabId); validatePageUrl(tab.pendingUrl || tab.url); await this.api.tabs.remove(tabId); } catch {}
    }
    await this.save();
  }
  async close() {
    for (const tabId of [...this.owned.keys()]) await this.closeTab(tabId);
    this.connected = false;
    this.api.debugger.onDetach.removeListener(this.detachListener);
    this.api.tabs.onRemoved.removeListener(this.removeListener);
    await this.saveChain;
  }
}

export class ExtensionBrowser extends BrowserCore {
  constructor() {
    super();
    this.tabGroups = null;
  }
  ensureTabGroups() {
    if (!this.tabGroups) this.tabGroups = new TabGroupManager(globalThis.chrome);
    return this.tabGroups;
  }
  get connected() { return this.cdp?.connected === true && this.cdp.attached.has(this.dataPage?.sessionId); }
  async connect(onLost = () => {}) {
    await this.close();
    this.cdp = new ChromeTransport(globalThis.chrome, onLost, this.ensureTabGroups());
    this.background = true;
    this.studentIds.clear();
    this.courseContexts.clear(); this.courseDetails.clear();
    try {
      const url = loginUrl(this.platform);
      this.dataPage = await this.newPage(url);
      await this.waitForPage(this.dataPage, new URL(url).origin);
      return 'Chrome 插件';
    } catch (error) { await this.close(); throw error; }
  }
  async newPage(url) {
    const page = await this.cdp.create(url, this.background, this.muted);
    // The user may toggle mute while the debugger is attaching to the new tab.
    try { await this.cdp.api.tabs.update(page.sessionId, {muted:this.muted}); }
    catch (error) { await this.cdp.closeTab(page.sessionId); throw error; }
    return page;
  }
  async setMuted(muted) {
    if (typeof muted !== 'boolean') throw new Error('无效的静音选项');
    if (this.playerPage && this.connected) {
      const tab = await this.cdp.api.tabs.get(this.playerPage.sessionId);
      validatePageUrl(tab.pendingUrl || tab.url);
      await this.cdp.api.tabs.update(this.playerPage.sessionId, {muted});
    }
    await super.setMuted(muted);
  }
  async openTask(url) {
    const tab = await chrome.tabs.create({url:validatePageUrl(url), active:true});
    await this.ensureTabGroups().addTab(tab).catch(() => {});
    return tab;
  }
  async closePlayer() {
    if (!this.playerPage) return;
    const page = this.playerPage;
    this.playerPage = null;
    await this.cdp?.closeTab(page.sessionId).catch(() => {});
  }
  async close() {
    for (const lane of this.lanes) await lane.close().catch(() => {});
    this.lanes.clear();
    await this.pause().catch(() => {});
    await this.closePlayer();
    if (this.ownsConnection) await this.cdp?.close();
    this.cdp = null;
    this.dataPage = null;
  }
}

export async function recoverOwnedTabs(api = globalThis.chrome) {
  // session storage survives service-worker suspension, but not a browser restart.
  const {ownedTabs = []} = await api.storage.session.get('ownedTabs');
  let recovered = 0;
  for (const entry of ownedTabs) {
    if (!Number.isInteger(entry.tabId)) continue;
    try {
      validatePageUrl(entry.url);
      const tab = await api.tabs.get(entry.tabId);
      if (tab.url !== entry.url) continue;
      await api.debugger.detach({tabId:entry.tabId}).catch(() => {});
      await api.tabs.remove(entry.tabId);
      recovered++;
    } catch {}
  }
  await api.storage.session.set({ownedTabs:[]});
  return recovered;
}
