import {test} from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {build} from 'esbuild';
import {ChromeTransport, ExtensionBrowser, TAB_GROUP_TITLE, TAB_GROUP_COLOR, recoverOwnedTabs} from '../../extension/browser.mjs';
import {validateManifest} from '../../scripts/extension-package.mjs';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';

class Event {
  listeners = new Set();
  addListener(fn) { this.listeners.add(fn); }
  removeListener(fn) { this.listeners.delete(fn); }
  fire(...args) { return [...this.listeners].map(fn => fn(...args)); }
}
function fakeChrome(stored = {}) {
  const tabs = new Map(), groups = new Map(), attached = new Set(), calls = [], local = {}, session = {};
  const onDetach = new Event(), onRemoved = new Event();
  Object.assign(local, structuredClone(stored));
  let sequence = 0, groupSequence = 0, focusSupported = true;
  const storageArea = store => ({
    async get(keys) { return Object.fromEntries((Array.isArray(keys)?keys:[keys]).filter(k => k in store).map(k => [k, structuredClone(store[k])])); },
    async set(value) { Object.assign(store, structuredClone(value)); },
    async setAccessLevel(value) { calls.push(['access', value.accessLevel]); },
  });
  const pruneEmptyGroup = groupId => {
    if (!Number.isInteger(groupId) || groupId < 0) return;
    if (![...tabs.values()].some(t => t.groupId === groupId)) groups.delete(groupId);
  };
  const api = {
    runtime:{
      id:'test-extension', getURL:name => 'chrome-extension://test-extension/'+name,
      onConnect:new Event(), onMessage:new Event(),
      async getContexts() { return [...tabs.values()].filter(t => t.url === api.runtime.getURL('index.html')).map(t => ({tabId:t.id})); },
    },
    action:{onClicked:new Event()},
    storage:{local:storageArea(local), session:storageArea(session)},
    tabs:{
      onRemoved,
      async create(options) { const tab = {...options,id:++sequence,windowId:options.windowId ?? 1,groupId:-1}; tabs.set(tab.id,tab); calls.push(['create',tab.id,options]); return tab; },
      async get(id) { if (!tabs.has(id)) throw new Error('Tab missing'); return tabs.get(id); },
      async update(id,options) { Object.assign(await this.get(id),options); calls.push(['update',id,options]); return tabs.get(id); },
      async remove(id) { const prevGroup = tabs.get(id)?.groupId; tabs.delete(id); attached.delete(id); pruneEmptyGroup(prevGroup); calls.push(['remove',id]); onRemoved.fire(id); },
      async group(options) {
        const tabIds = Array.isArray(options.tabIds) ? options.tabIds : [options.tabIds];
        if (!tabIds.length) throw new Error('No tabs');
        let groupId = options.groupId;
        if (groupId !== undefined) {
          if (!groups.has(groupId)) throw new Error('No group with id: ' + groupId);
        } else {
          const firstTab = await this.get(tabIds[0]);
          const windowId = options.createProperties?.windowId ?? firstTab.windowId;
          groupId = ++groupSequence;
          groups.set(groupId, {id:groupId, windowId, title:'', color:'grey', collapsed:false});
        }
        const targetGroup = groups.get(groupId);
        for (const tabId of tabIds) {
          const tab = await this.get(tabId);
          const prevGroup = tab.groupId;
          tab.groupId = groupId;
          tab.windowId = targetGroup.windowId;
          if (prevGroup !== groupId) pruneEmptyGroup(prevGroup);
        }
        calls.push(['group', tabIds, groupId]);
        return groupId;
      },
    },
    tabGroups:{
      async get(groupId) { if (!groups.has(groupId)) throw new Error('No group with id: ' + groupId); return structuredClone(groups.get(groupId)); },
      async update(groupId, props) {
        if (!groups.has(groupId)) throw new Error('No group with id: ' + groupId);
        Object.assign(groups.get(groupId), props);
        calls.push(['groupUpdate', groupId, props]);
        return structuredClone(groups.get(groupId));
      },
      async query(filter = {}) {
        return [...groups.values()].filter(g =>
          (filter.title === undefined || g.title === filter.title) &&
          (filter.windowId === undefined || g.windowId === filter.windowId)
        ).map(g => structuredClone(g));
      },
    },
    windows:{async update(id,options) { calls.push(['window',id,options]); }},
    debugger:{
      onDetach,
      async attach(target, version) { attached.add(target.tabId); calls.push(['attach',target.tabId,version]); },
      async detach(target) { attached.delete(target.tabId); calls.push(['detach',target.tabId]); onDetach.fire(target,'canceled_by_user'); },
      async sendCommand(target, method, params) {
        calls.push(['command',target.tabId,method,params]);
        if (!attached.has(target.tabId)) throw new Error('Not attached');
        if (method === 'Emulation.setFocusEmulationEnabled' && !focusSupported) throw new Error('Unsupported command');
        if (method === 'Runtime.evaluate') {
          const tab = tabs.get(target.tabId);
          const value = await vm.runInNewContext(params.expression, {
            URL, AbortSignal, location:{origin:new URL(tab.url).origin},
            document:{readyState:'complete', querySelector:()=>null},
            fetch:async(route, options) => {
              calls.push(['fetch', route, options, new URL(tab.url).origin]);
              const response = api.responses.get(route);
              if (!response) throw new Error('No response fixture: '+route);
              const status=response.httpStatus||200;
              return {ok:status>=200&&status<300,status,json:async()=>{if(response.invalidJson)throw new Error('Invalid JSON');return structuredClone(response);}};
            },
          });
          return {result:{value}};
        }
        return {};
      },
    },
    responses:new Map(),
  };
  return {api,tabs,groups,attached,calls,local,session,unsupportedFocus(){focusSupported=false;}};
}
async function until(fn, limit = 100) {
  for (let i=0;i<limit;i++) { if (fn()) return; await new Promise(resolve=>setTimeout(resolve,5)); }
  throw new Error('Extension condition timed out');
}

test('extension uses independent Chrome debugger tabs and closes only owned tabs',async()=>{
  const f=fakeChrome(), transport=new ChromeTransport(f.api);
  const user=await f.api.tabs.create({url:'https://tsinghua.yuketang.cn/pro/',active:true});
  const first=await transport.create('https://tsinghua.yuketang.cn/ai-workspace/lms-graph/1/video/2',true);
  const second=await transport.create('https://pro.yuketang.cn/ai-workspace/lms-graph/1/video/3',true);
  assert.notEqual(first.sessionId,second.sessionId);
  assert.equal(f.tabs.get(first.sessionId).active,false);
  assert.equal(f.tabs.get(second.sessionId).autoDiscardable,false);
  assert.equal(f.calls.filter(c=>c[0]==='command'&&c[2]==='Emulation.setFocusEmulationEnabled').length,2);
  assert.equal(f.attached.has(user.id),false);
  assert.equal(user.groupId,-1);
  assert.equal(f.groups.size,1);
  const groupId=f.tabs.get(first.sessionId).groupId;
  assert.ok(groupId>0);
  assert.equal(f.tabs.get(second.sessionId).groupId,groupId);
  assert.equal(f.groups.get(groupId).title,TAB_GROUP_TITLE);
  assert.equal(f.groups.get(groupId).color,TAB_GROUP_COLOR);
  await transport.close();
  assert.deepEqual([...f.tabs.keys()],[user.id]);
  assert.equal(f.api.debugger.onDetach.listeners.size,0);
  assert.deepEqual(f.session.ownedTabs,[]);
});
test('concurrent extension tabs share a single tab group and recreate it after all grouped tabs close',async()=>{
  const f=fakeChrome(), transport=new ChromeTransport(f.api);
  const created=await Promise.all([1,2,3,4].map(n=>transport.create(`https://tsinghua.yuketang.cn/ai-workspace/lms-graph/1/video/${n}`,true)));
  assert.equal(f.groups.size,1);
  const firstGroupId=f.tabs.get(created[0].sessionId).groupId;
  assert.ok(created.every(p=>f.tabs.get(p.sessionId).groupId===firstGroupId));
  assert.equal(f.groups.get(firstGroupId).title,TAB_GROUP_TITLE);
  for(const page of created)await transport.closeTab(page.sessionId);
  assert.equal(f.groups.size,0);
  const next=await transport.create('https://tsinghua.yuketang.cn/ai-workspace/lms-graph/1/graph/9',true);
  assert.equal(f.groups.size,1);
  const recreatedId=f.tabs.get(next.sessionId).groupId;
  assert.notEqual(recreatedId,firstGroupId);
  assert.equal(f.groups.get(recreatedId).title,TAB_GROUP_TITLE);
  await transport.close();
});
test('unsupported background focus cleans up its tab and reports a usable error',async()=>{
  const f=fakeChrome(),transport=new ChromeTransport(f.api);f.unsupportedFocus();
  await assert.rejects(transport.create('https://tsinghua.yuketang.cn/pro/',true),/前台播放/);
  assert.equal(f.tabs.size,0);assert.equal(f.attached.size,0);
  await transport.close();
});
test('debugger detach retains ownership until explicit cleanup and notifies once',async()=>{
  const f=fakeChrome();let notifications=0;
  const transport=new ChromeTransport(f.api,()=>{notifications++;});
  const page=await transport.create('https://tsinghua.yuketang.cn/pro/',false);
  f.api.debugger.onDetach.fire({tabId:page.sessionId},'canceled_by_user');
  f.api.debugger.onDetach.fire({tabId:page.sessionId},'canceled_by_user');
  assert.equal(notifications,1);assert.equal(transport.owned.size,1);
  await assert.rejects(transport.call('Runtime.enable',{},page.sessionId),/连接已断开/);
  await transport.close();assert.equal(f.tabs.size,0);assert.equal(notifications,1);
});
test('redirects to unrelated sites block debug actions and leave the user tab open',async()=>{
  const f=fakeChrome(),transport=new ChromeTransport(f.api);
  const page=await transport.create('https://tsinghua.yuketang.cn/pro/',false);
  const count=f.calls.filter(c=>c[0]==='command').length;
  f.tabs.get(page.sessionId).url='https://example.com/';
  await assert.rejects(transport.call('Runtime.evaluate',{expression:'document.title'},page.sessionId),/雨课堂/);
  assert.equal(f.calls.filter(c=>c[0]==='command').length,count);
  await transport.close();assert.equal(f.tabs.size,1);assert.equal(f.attached.size,0);
});
test('navigation validates the next destination and foreground mode activates the tab',async()=>{
  const f=fakeChrome(),transport=new ChromeTransport(f.api);
  const page=await transport.create('https://tsinghua.yuketang.cn/pro/',false);
  await assert.rejects(transport.call('Page.navigate',{url:'https://example.com'},page.sessionId),/雨课堂/);
  await transport.call('Page.bringToFront',{},page.sessionId);
  assert.ok(f.calls.some(c=>c[0]==='update'&&c[1]===page.sessionId&&c[2].active));
  assert.ok(f.calls.some(c=>c[0]==='window'&&c[2].focused));
  await transport.close();
});
test('service worker recovery closes matching owned tabs and ignores stale tab IDs',async()=>{
  const f=fakeChrome();
  const owned=await f.api.tabs.create({url:'https://tsinghua.yuketang.cn/pro/',active:false});
  const changed=await f.api.tabs.create({url:'https://example.com/',active:true});
  f.session.ownedTabs=[{tabId:owned.id,url:owned.url},{tabId:changed.id,url:owned.url},{tabId:999,url:owned.url}];
  assert.equal(await recoverOwnedTabs(f.api),1);
  assert.deepEqual([...f.tabs.keys()],[changed.id]);assert.deepEqual(f.session.ownedTabs,[]);
});
test('Manifest fails validation if extra domains or external messaging are enabled',async()=>{
  const manifest=JSON.parse(await readFile(new URL('../../extension/manifest.json',import.meta.url),'utf8'));
  validateManifest(manifest);
  assert.throws(()=>validateManifest({...manifest,permissions:['debugger','storage','tabs']}),/权限/);
  assert.throws(()=>validateManifest({...manifest,host_permissions:['<all_urls>']}),/域名/);
  assert.throws(()=>validateManifest({...manifest,externally_connectable:{matches:['https://example.com/*']}}),/外部入口/);
});

// Exercise the bundled MV3 entry point and the real serialized student API fetch.
const workerBundle=build({entryPoints:[fileURLToPath(new URL('../../extension/service-worker.mjs',import.meta.url))],write:false,bundle:true,format:'iife',platform:'browser',target:'chrome118',minify:false});
async function workerFixture(stored) {
  const f=fakeChrome(stored);
  const bundle=await workerBundle;
  vm.runInNewContext(bundle.outputFiles[0].text,{chrome:f.api,structuredClone,URL,AbortController,setTimeout,clearTimeout,console});
  const sender={id:f.api.runtime.id,url:f.api.runtime.getURL('index.html')};
  const action=(route,input={},givenSender=sender)=>new Promise((resolve,reject)=>{
    const accepted=f.api.runtime.onMessage.fire({kind:'study-desk-action',route,input},givenSender,response=>response.ok?resolve(response.value):reject(new Error(response.error)));
    if(!accepted.includes(true))resolve('ignored');
  });
  await action('/api/state');
  return {...f,action};
}
test('bundled worker rejects other senders, restores cache, and deduplicates the dashboard',async()=>{
  const f=await workerFixture();
  assert.equal(await f.action('/api/state',{}, {id:f.api.runtime.id,url:'https://tsinghua.yuketang.cn/pro/'}),'ignored');
  assert.equal(await f.action('/api/state',{}, {id:'other-extension',url:f.api.runtime.getURL('index.html')}),'ignored');
  const initial=await f.action('/api/state');assert.equal(initial.cacheOnly,true);assert.equal(initial.connection.connected,false);
  await assert.rejects(f.action('/api/queue/start',{ids:['1:2'],speed:1.5}),/同步最新/);
  f.api.action.onClicked.fire();await until(()=>f.tabs.size===1);
  f.api.action.onClicked.fire();await until(()=>f.calls.some(c=>c[0]==='window'));
  assert.equal(f.tabs.size,1);assert.equal(f.attached.size,0);
});
test('bundled worker connects, syncs course todos, and disconnects without a local server',async()=>{
  const f=await workerFixture();
  f.api.responses.set('/mooc-api/v1/lms/user/user-courses/?status=1&page=1&no_page=1&no_term=true&uv_id=2598', {data:{count:1,product_list:[{classroom_id:1,course_id:2,sku_id:3,course_sign:'sign',course_name:'测试课程',classroom_name:'测试班级',classroom_term:1}]}});
  f.api.responses.set('/c27/online_courseware/course/classroom/1/3/study_stat/?term=latest&uv_id=2598', {data:{study_progress:12,unit_progress:{total:2,completed:0},unfinished:{total:2}}});
  f.api.responses.set('/c27/online_courseware/course/classroom/1/3/todo_list/?client_type=web&term=latest&uv_id=2598', {data:{count:{total:2},result:[{leaf_id:4,name:'视频一',type:0},{leaf_id:5,name:'作业一',type:6}]}});
  await f.action('/api/browser/open');const loginId=[...f.tabs.keys()][0];
  assert.equal((await f.action('/api/connect')).connection.connected,true);
  const dataId=[...f.tabs.keys()].find(id=>id!==loginId);
  assert.equal(f.groups.size,1);
  assert.ok(f.tabs.get(loginId).groupId>0);
  assert.equal(f.tabs.get(dataId).groupId,f.tabs.get(loginId).groupId);
  assert.equal(f.groups.get(f.tabs.get(loginId).groupId).title,TAB_GROUP_TITLE);
  const synced=await f.action('/api/sync');
  assert.equal(synced.courses[0].name,'测试课程');assert.equal(synced.courses[0].tasks.length,2);assert.equal(synced.cacheOnly,false);
  assert.equal(f.local.courses[0].tasks[1].type,6);
  const request=f.calls.find(c=>c[0]==='fetch');
  assert.equal(request[2].method,'GET');assert.equal(request[2].credentials,'same-origin');assert.equal(request[2].headers.xtbz,'cloud');
  assert.ok(!('cookie' in request[2].headers));
  const disconnected=await f.action('/api/service/stop');assert.equal(disconnected.connection.connected,false);
  assert.deepEqual([...f.tabs.keys()],[loginId]);assert.equal(f.attached.size,0);
});
test('platform choice controls the connection and API origin and invalidates old connections',async()=>{
  const f=await workerFixture();
  await assert.rejects(f.action('/api/platform',{platform:'other'}),/校园版/);
  const chosen=await f.action('/api/platform',{platform:'official'});
  assert.equal(chosen.platform,'official');assert.equal(chosen.maxConcurrency,16);assert.equal(f.local.platform,'official');
  await f.action('/api/browser/open');
  assert.equal([...f.tabs.values()][0].url,'https://pro.yuketang.cn/v2/web/index');
  await f.action('/api/connect');
  const dataTab=[...f.tabs.values()].find(t=>f.attached.has(t.id));
  assert.equal(new URL(dataTab.url).origin,'https://pro.yuketang.cn');
  f.api.responses.set('/v2/api/web/courses/list?identity=2',{errcode:0,data:{list:[]}});
  const synced=await f.action('/api/sync');assert.equal(synced.cacheOnly,false);
  assert.equal(f.calls.find(c=>c[0]==='fetch')[3],'https://pro.yuketang.cn');
  const changed=await f.action('/api/platform',{platform:'school'});
  assert.equal(changed.connection.connected,false);assert.equal(changed.cacheOnly,true);assert.equal(f.tabs.has(dataTab.id),false);
  await f.action('/api/connect');
  assert.equal(new URL([...f.tabs.values()].find(t=>f.attached.has(t.id)).url).origin,'https://tsinghua.yuketang.cn');
  await f.action('/api/service/stop');
  const reloaded=await workerFixture(f.local);
  assert.equal((await reloaded.action('/api/state')).platform,'school');
});
test('bundled worker accepts multi-select enqueue and append while retaining its active limit',async t=>{
  const f=await workerFixture();t.after(()=>f.action('/api/service/stop'));
  f.api.responses.set('/mooc-api/v1/lms/user/user-courses/?status=1&page=1&no_page=1&no_term=true&uv_id=2598',{data:{count:1,product_list:[{classroom_id:1,course_id:2,sku_id:3,course_sign:'sign',course_name:'测试课程'}]}});
  f.api.responses.set('/c27/online_courseware/course/classroom/1/3/study_stat/?term=latest&uv_id=2598',{data:{study_progress:0}});
  f.api.responses.set('/c27/online_courseware/course/classroom/1/3/todo_list/?client_type=web&term=latest&uv_id=2598',{data:{count:{total:3},result:[4,5,6].map(leaf_id=>({leaf_id,name:'视频'+leaf_id,type:0}))}});
  f.api.responses.set('/c27/api/v1/platfrom/watermark?uv_id=2598&classroom_id=1',{data:{video_multiple_play_disabled:false}});
  for(const id of [4,5,6]){
    f.api.responses.set(`/mooc-api/v1/lms/learn/leaf_info/1/${id}/`,{data:{user_id:7}});
    f.api.responses.set(`/video-log/get_video_watch_progress/?cid=2&user_id=7&classroom_id=1&video_type=video&vtype=rate&video_id=${id}&snapshot=1&no_loading=true`,{data:{[id]:{completed:0,rate:0}}});
  }
  await f.action('/api/connect');await f.action('/api/sync');
  const initial=await f.action('/api/queue/enqueue',{ids:['1:4'],speed:1.5,concurrency:2,muted:true});
  assert.equal(initial.added,1);
  const appended=await f.action('/api/queue/enqueue',{ids:['1:4','1:5','1:6'],speed:2,concurrency:16,muted:false});
  assert.equal(appended.added,2);assert.equal(appended.queue.items.length,3);
  assert.equal(appended.queue.concurrency,2);assert.equal(appended.queue.muted,true);
  assert.ok(appended.queue.activeIds.length<=2);
  assert.equal((await f.action('/api/queue/enqueue',{ids:['1:6']})).added,0);
});
test('school-authenticated tabs are not used for official platform requests',async()=>{
  const f=await workerFixture({platform:'official'});
  await f.action('/api/connect');
  const tab=[...f.tabs.values()].find(t=>f.attached.has(t.id));
  tab.url='https://tsinghua.yuketang.cn/pro/';
  await assert.rejects(f.action('/api/sync'),/所选版本/);
  assert.equal(f.calls.filter(c=>c[0]==='fetch').length,0);
  await f.action('/api/service/stop');
});
test('official native catalog and classroom details supply the SKU and scoped student requests',async t=>{
  const f=await workerFixture({platform:'official'});t.after(()=>f.action('/api/service/stop'));
  f.api.responses.set('/v2/api/web/courses/list?identity=2',{errcode:0,data:{list:[
    {classroom_id:1,name:'课程班级',role:5,course:{id:2,name:'官方课程',university_id:2990,platform:3}},
    {classroom_id:9,name:'普通课堂',role:6,course:{id:8,name:'无线上单元',university_id:0,platform:3}},
  ]}});
  f.api.responses.set('/v2/api/web/classrooms/1?role=5',{errcode:0,data:{course_id:2,free_sku_id:3,uv_id:2990,platform:3,course_sign:'sign'}});
  f.api.responses.set('/v2/api/web/classrooms/9?role=5',{errcode:0,data:{course_id:8,uv_id:0,platform:3}});
  f.api.responses.set('/c27/online_courseware/course/classroom/1/3/study_stat/?term=latest&uv_id=2990',{success:true,data:{study_progress:12,unit_progress:{completed:0,total:1},unfinished:{total:1}}});
  f.api.responses.set('/c27/online_courseware/course/classroom/1/3/todo_list/?client_type=web&term=latest&uv_id=2990',{success:true,data:{count:{total:1},result:[{leaf_id:4,name:'视频',type:0}]}});
  f.api.responses.set('/c27/api/v1/platfrom/watermark?uv_id=2990&classroom_id=1',{success:true,data:{video_multiple_play_disabled:false}});
  f.api.responses.set('/mooc-api/v1/lms/learn/leaf_info/1/4/',{success:true,data:{user_id:7}});
  f.api.responses.set('/video-log/get_video_watch_progress/?cid=2&user_id=7&classroom_id=1&video_type=video&vtype=rate&video_id=4&snapshot=1&no_loading=true',{success:true,data:{4:{completed:1,rate:1}}});
  await f.action('/api/connect');const synced=await f.action('/api/sync');
  assert.equal(synced.courses.length,2);assert.equal(synced.courses[0].skuId,3);assert.equal(synced.courses[0].universityId,2990);
  assert.equal(synced.courses[0].name,'官方课程');assert.equal(synced.courses[0].tasks[0].id,'1:4');
  assert.equal(synced.courses[1].lmsAvailable,false);assert.equal(synced.courses[1].error,null);
  const catalog=f.calls.find(c=>c[0]==='fetch');
  assert.equal(catalog[1],'/v2/api/web/courses/list?identity=2');assert.equal(catalog[2].headers.xtbz,'ykt');assert.equal(catalog[2].headers['university-id'],'0');
  const scoped=f.calls.find(c=>c[0]==='fetch'&&c[1].includes('/todo_list/'));
  assert.equal(scoped[2].headers.xtbz,'ykt');assert.equal(scoped[2].headers['university-id'],'2990');assert.equal(scoped[2].headers['classroom-id'],'1');
  assert.equal(scoped[2].headers['Xt-Agent'],'web');assert.equal(scoped[3],'https://pro.yuketang.cn');
  assert.equal(f.calls.filter(c=>c[0]==='fetch'&&c[1].includes('user-courses')).length,0);
  await f.action('/api/queue/enqueue',{ids:['1:4'],speed:1.5,concurrency:2,muted:true});
  await until(()=>f.local.restoredPlan?.ids.length===0);
  assert.equal((await f.action('/api/state')).queue.items[0].status,'completed');
});
test('official catalog failures retain cached courses, block playback, and identify authentication versus API errors',async t=>{
  const cached=[{id:1,name:'缓存课程',courseId:2,skuId:3,tasks:[{id:'1:4',type:0,status:'pending'}]}];
  const f=await workerFixture({platform:'official',courses:cached});t.after(()=>f.action('/api/service/stop'));
  await f.action('/api/connect');
  f.api.responses.set('/v2/api/web/courses/list?identity=2',{errcode:10005,errmsg:'请求参数不正确'});
  await assert.rejects(f.action('/api/sync'),/10005.*参数/);
  let state=await f.action('/api/state');assert.equal(state.cacheOnly,true);assert.equal(state.courses[0].name,'缓存课程');assert.equal(state.connection.loginRequired,false);
  await assert.rejects(f.action('/api/queue/enqueue',{ids:['1:4'],speed:1}),/同步最新/);
  f.api.responses.set('/v2/api/web/courses/list?identity=2',{httpStatus:401});
  await assert.rejects(f.action('/api/sync'),/HTTP 401.*登录/);
  state=await f.action('/api/state');assert.equal(state.connection.loginRequired,true);
  f.api.responses.set('/v2/api/web/courses/list?identity=2',{invalidJson:true});
  await assert.rejects(f.action('/api/sync'),/未返回课程数据/);
});
test('when every classroom refresh fails, cached tasks are not allowed to start',async t=>{
  const f=await workerFixture({courses:[{id:1,courseId:2,skuId:3,tasks:[{id:'1:4',type:0,status:'pending'}]}]});
  t.after(()=>f.action('/api/service/stop'));
  f.api.responses.set('/mooc-api/v1/lms/user/user-courses/?status=1&page=1&no_page=1&no_term=true&uv_id=2598',{data:{count:1,product_list:[{classroom_id:1,course_id:2,sku_id:3,course_name:'课程'}]}});
  f.api.responses.set('/c27/online_courseware/course/classroom/1/3/study_stat/?term=latest&uv_id=2598',{httpStatus:403});
  f.api.responses.set('/c27/online_courseware/course/classroom/1/3/todo_list/?client_type=web&term=latest&uv_id=2598',{httpStatus:403});
  await f.action('/api/connect');const state=await f.action('/api/sync');
  assert.equal(state.cacheOnly,true);assert.match(state.courses[0].error,/HTTP 403/);
  await assert.rejects(f.action('/api/queue/enqueue',{ids:['1:4'],speed:1}),/同步最新/);
});
test('restored official tasks can be opened without implicitly opening a school page',async()=>{
  const task={id:'1:5',type:6,url:'https://tsinghua.yuketang.cn/ai-workspace/lms-graph/1/exercise/5?node_id=7'};
  const f=await workerFixture({platform:'official',courses:[{id:1,sign:'sign',tasks:[task]}]});
  await f.action('/api/task/open',{id:task.id});
  const opened=[...f.tabs.values()].at(-1);
  assert.equal(new URL(opened.url).origin,'https://pro.yuketang.cn');assert.equal(new URL(opened.url).pathname,'/ai-workspace/lms-graph/1/exercise/5');
  assert.equal(new URL(opened.url).searchParams.get('node_id'),'7');
  assert.equal(f.tabs.size,1);
});
test('restored sixteen-video and mute preferences survive worker restart without autoplay',async()=>{
  const plan={ids:['1:4'],mode:'background',concurrency:16,speed:2,muted:true};
  const f=await workerFixture({restoredPlan:plan,platform:'official'});
  const state=await f.action('/api/state');
  assert.deepEqual(JSON.parse(JSON.stringify(state.restoredPlan)),plan);assert.equal(state.queue.status,'idle');assert.equal(f.tabs.size,0);
  await assert.rejects(f.action('/api/queue/mute',{muted:'true'}),/静音/);
});
test('extension mute controls the owned tab as well as the media without muting other sites',async()=>{
  const f=fakeChrome(),transport=new ChromeTransport(f.api),bridge=new ExtensionBrowser();
  bridge.cdp=transport;
  bridge.dataPage=await transport.create('https://tsinghua.yuketang.cn/pro/',false);
  bridge.playerPage=await transport.create('https://pro.yuketang.cn/ai-workspace/lms-graph/1/video/2',true,true);
  assert.equal(f.tabs.get(bridge.playerPage.sessionId).muted,true);
  const media={muted:true};bridge.evaluate=async(_page,expression)=>vm.runInNewContext(expression,{location:{origin:'https://pro.yuketang.cn'},document:{querySelector:()=>media}});
  await bridge.setMuted(false);assert.equal(media.muted,false);assert.equal(f.tabs.get(bridge.playerPage.sessionId).muted,false);
  const tab=f.tabs.get(bridge.playerPage.sessionId);tab.url='https://example.com/';
  await assert.rejects(bridge.setMuted(true),/雨课堂/);assert.equal(tab.muted,false);
  await transport.close();
});
test('bundled worker opens an article task tab, completes after load, and closes only the article tab',async t=>{
  const f=await workerFixture();t.after(()=>f.action('/api/service/stop'));
  f.api.responses.set('/mooc-api/v1/lms/user/user-courses/?status=1&page=1&no_page=1&no_term=true&uv_id=2598',{data:{count:1,product_list:[{classroom_id:1,course_id:2,sku_id:3,course_sign:'sign',course_name:'测试课程'}]}});
  f.api.responses.set('/c27/online_courseware/course/classroom/1/3/study_stat/?term=latest&uv_id=2598',{data:{study_progress:50,unit_progress:{completed:0,total:1},unfinished:{total:1}}});
  f.api.responses.set('/c27/online_courseware/course/classroom/1/3/todo_list/?client_type=web&term=latest&uv_id=2598',{data:{count:{total:1},result:[{leaf_id:9,name:'导学图文',type:3}]}});
  await f.action('/api/connect');
  const dataTabId=[...f.tabs.keys()][0];
  await f.action('/api/sync');
  const started=await f.action('/api/queue/enqueue',{ids:['1:9'],speed:1.5,concurrency:2,muted:false});
  assert.equal(started.added,1);
  await until(()=>f.local.restoredPlan?.ids.length===0 && f.tabs.size===1, 600);
  const finalState=await f.action('/api/state');
  assert.equal(finalState.queue.items[0].status,'completed');
  assert.deepEqual([...f.tabs.keys()],[dataTabId]);
  assert.ok(f.calls.some(c=>c[0]==='create'&&c[2].url.includes('/ai-workspace/lms-graph/1/graph/9')));
  assert.ok(f.calls.some(c=>c[0]==='remove'&&c[1]!==dataTabId));
  assert.equal(f.groups.size,1);
  const dataGroupId=f.tabs.get(dataTabId).groupId;
  assert.ok(f.calls.some(c=>c[0]==='group'&&c[2]===dataGroupId&&c[1][0]!==dataTabId));
});
