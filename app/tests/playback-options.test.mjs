import {test} from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {BrowserCore, SCHOOL, OFFICIAL, loginUrl, taskUrl, videoUrl, articleUrl, validatePlatform} from '../browser-core.mjs';

const course={id:3203824,sign:'8NpUsaMXAnN'};
test('platform selection maps login, assignment and video URLs while retaining task identity',()=>{
  assert.equal(new URL(loginUrl('school')).origin,SCHOOL);
  assert.equal(new URL(loginUrl('official')).origin,OFFICIAL);
  const exercise={type:6,url:SCHOOL+'/ai-workspace/lms-graph/3203824/exercise/6067663?node_id=375676&fromProIframe=1&isyth=1&is_chapter=1'};
  const official=new URL(taskUrl(course,exercise,'official'));
  assert.equal(official.origin,OFFICIAL);assert.equal(official.pathname,'/ai-workspace/lms-graph/3203824/exercise/6067663');
  assert.equal(official.searchParams.get('node_id'),'375676');assert.equal(official.searchParams.has('fromProIframe'),false);
  assert.equal(new URL(taskUrl(course,exercise,'school')).origin,SCHOOL);
  const video={leafId:6067660,type:0,chapterId:375676};
  assert.equal(new URL(videoUrl(course,video,'official')).origin,OFFICIAL);
  assert.equal(new URL(taskUrl(course,{type:6},'official')).pathname,'/v2/web/studentLog/3203824');
  assert.throws(()=>validatePlatform('__proto__'));
  assert.throws(()=>taskUrl(course,{type:6,url:'https://example.com/exercise'},'official'));
  const article={leafId:6067668,type:3,chapterId:375676};
  assert.equal(articleUrl(course,article,'school'),`${SCHOOL}/ai-workspace/lms-graph/3203824/graph/6067668?node_id=375676&fromProIframe=1&isyth=1&is_chapter=1`);
  const officialArticle=new URL(articleUrl(course,article,'official'));
  assert.equal(officialArticle.origin,OFFICIAL);assert.equal(officialArticle.pathname,'/ai-workspace/lms-graph/3203824/graph/6067668');
  assert.equal(officialArticle.searchParams.has('fromProIframe'),false);
  assert.equal(new URL(taskUrl(course,article,'official')).pathname,'/ai-workspace/lms-graph/3203824/graph/6067668');
  const legacyArticle={leafId:6067668,type:3,url:`${SCHOOL}/pro/lms/8NpUsaMXAnN/3203824/graph/6067668`};
  assert.equal(articleUrl(course,legacyArticle,'official'),`${OFFICIAL}/pro/lms/8NpUsaMXAnN/3203824/graph/6067668`);
  assert.equal(taskUrl(course,legacyArticle,'official'),`${OFFICIAL}/pro/lms/8NpUsaMXAnN/3203824/graph/6067668`);
  const landingArticle={leafId:6067668,type:3,chapterId:375676,url:`${SCHOOL}/pro/lms/8NpUsaMXAnN/3203824/studycontent`};
  assert.equal(new URL(articleUrl(course,landingArticle,'official')).pathname,'/ai-workspace/lms-graph/3203824/graph/6067668');
  assert.equal(new URL(taskUrl(course,{type:6,url:`${SCHOOL}/pro/lms/8NpUsaMXAnN/3203824/studycontent`},'official')).pathname,'/v2/web/studentLog/3203824');
  assert.throws(()=>articleUrl(course,{type:0,leafId:1}),/图文/);
});
test('article navigation opens the page, inspects loading/completion state, and closes the tab',async()=>{
  const calls=[];
  const bridge=new BrowserCore();
  bridge.cdp={connected:true,async call(method,params,sessionId){calls.push([method,params,sessionId]);return {};}};
  bridge.platform='official';
  bridge.background=true;
  let opened;
  bridge.newPage=async url=>{opened=url;return {targetId:'t-article',sessionId:7};};
  bridge.waitForPage=async()=>{};
  await bridge.navigateArticle(course,{type:3,leafId:6067668,chapterId:375676});
  assert.equal(new URL(opened).origin,OFFICIAL);
  assert.equal(new URL(opened).pathname,'/ai-workspace/lms-graph/3203824/graph/6067668');
  let readyState='loading',loadingVisible=true,text='';
  const loader={getClientRects:()=>loadingVisible?[{width:10,height:10}]:[]};
  bridge.evaluate=async(_page,expression)=>vm.runInNewContext(expression,{
    location:{origin:OFFICIAL},
    getComputedStyle:()=>({visibility:'visible'}),
    document:{
      readyState,
      body:{innerText:text},
      querySelector:()=>null,
      querySelectorAll:sel=>sel.includes('loading')?[loader]:[],
    },
  });
  assert.equal((await bridge.articleState()).loaded,false);
  readyState='complete';loadingVisible=false;text='图文正文';
  assert.equal((await bridge.articleState()).loaded,true);
  await bridge.closePlayer();
  assert.equal(bridge.playerPage,null);
  assert.ok(calls.some(c=>c[0]==='Target.closeTarget'&&c[1].targetId==='t-article'));
});
test('playback lanes inherit the selected platform and its shared data page',async()=>{
  const root=new BrowserCore();root.cdp={connected:true};root.dataPage={sessionId:'official-data'};root.platform='official';
  const lane=root.createPlaybackLane();
  assert.equal(lane.platform,'official');assert.equal(lane.dataPage,root.dataPage);
  let opened;
  lane.playbackPolicy=async()=>({});lane.newPage=async url=>{opened=url;return {sessionId:1};};lane.waitForPage=async()=>{};
  await lane.navigateVideo(course,{type:0,leafId:6067660});
  assert.equal(new URL(opened).origin,OFFICIAL);assert.equal(root.dataPage.sessionId,'official-data');
});
test('HTML video is muted before play, can toggle without seeking, and keeps its volume',async()=>{
  const bridge=new BrowserCore();bridge.cdp={connected:true};bridge.playerPage={sessionId:1};
  const observations=[];
  const video={muted:false,volume:0.65,currentTime:45,paused:true,async play(){observations.push(this.muted);this.paused=false;}};
  bridge.evaluate=async(_page,expression)=>vm.runInNewContext(expression,{
    location:{origin:OFFICIAL},document:{querySelector:()=>video,visibilityState:'visible',hasFocus:()=>true},
  });
  await bridge.setMuted(true);await bridge.play();
  assert.deepEqual(observations,[true]);assert.equal(video.currentTime,45);assert.equal(video.volume,0.65);
  await bridge.setMuted(false);assert.equal(video.muted,false);assert.equal(video.paused,false);
  await bridge.setMuted(true);video.muted=false;await bridge.play();
  assert.deepEqual(observations,[true,true]);
  await assert.rejects(bridge.setMuted('false'),/静音/);
});
test('setSpeed falls back to the highest supported speed within the target and ensureFocus matches mode',async()=>{
  const calls=[];
  const bridge=new BrowserCore();
  bridge.cdp={connected:true,async call(method,params,sessionId){calls.push([method,params,sessionId]);return {};}};
  bridge.playerPage={sessionId:9};
  let rate=1;
  bridge.playerState=async()=>({exists:true,availableSpeeds:[1,1.25],rate});
  bridge.elementPoint=async()=>({x:10,y:10});
  bridge.cdp.call=async(method,params,sessionId)=>{
    calls.push([method,params,sessionId]);
    if(method==='Input.dispatchMouseEvent'&&params.type==='mouseReleased')rate=1.25;
    return {};
  };
  assert.equal(await bridge.setSpeed(2),1.25);
  bridge.background=true;
  await bridge.ensureFocus();
  assert.ok(calls.some(c=>c[0]==='Emulation.setFocusEmulationEnabled'&&c[1].enabled===true&&c[2]===9));
  bridge.background=false;
  await bridge.ensureFocus();
  assert.ok(calls.some(c=>c[0]==='Page.bringToFront'&&c[2]===9));
});
