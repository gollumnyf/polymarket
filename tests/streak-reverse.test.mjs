import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../server/store.mjs';
import {PreviousDirectionEngine} from '../server/previous-direction-engine.mjs';
import {StreakReverseEngine} from '../server/streak-reverse-engine.mjs';
import {apiPath} from '../src/api.mjs';

const round=1800000000;
function fixture(t,streakRounds=3,waitForReversal=false){
  const sourceStore=new Store(':memory:'),store=new Store(':memory:');
  t.after(()=>{sourceStore.close();store.close();});
  let now=round*1000+1000;
  const clock=()=>now;
  const venue={readiness:()=>({enabled:false}),buy:()=>assert.fail('paper execution only')};
  const source=new PreviousDirectionEngine(sourceStore,venue,{now:clock});
  const engine=new StreakReverseEngine(store,venue,{source,now:clock,streakRounds,waitForReversal});
  const result=(start,outcome,status='resolved')=>sourceStore.saveHistoricalRound({round:start,end:start+300,slug:'r'+start,status,result:outcome},now);
  const market=(start,price=.65,seconds=1)=>{
    now=(start+seconds)*1000;
    engine.market={round:start,active:true,fetchedAt:now,conditionId:'c'+start,slug:'r'+start,feeSchedule:{rate:.05,exponent:1},
      outcomes:[{direction:'UP',assetId:'up',index:0},{direction:'DOWN',assetId:'down',index:1}]};
    const book={fetchedAt:now,tickSize:.01,minOrderSize:5,asks:[{price,size:100}],bids:[]};
    engine.books={UP:book,DOWN:book};
  };
  return {engine,source,sourceStore,store,result,market,venue,clock};
}

test('three immediately preceding shared market results must match, with official results preferred',t=>{
  const {engine,source,sourceStore,result}=fixture(t);
  assert.equal(engine.history,source.history);
  result(round-1200,'UP');result(round-600,'UP');result(round-300,'UP');
  assert.equal(engine.signal().direction,null);
  sourceStore.saveRoundPrediction({round:round-900,conditionId:'c'+(round-900),open:100,close:101,outcome:'UP',
    oracleWindow:60,source:'polymarket_crypto_price',observedAt:round*1000-1000});
  assert.equal(engine.signal().direction,'DOWN');
  assert.match(engine.signal().message,/预计/);
  result(round-900,'DOWN');
  assert.equal(engine.signal().direction,null);
  result(round-300,null,'void');
  assert.equal(engine.signal().code,'PREVIOUS_ROUND_VOID');
  assert.equal(apiPath('paper/start','/streak-reverse'),'/streak-reverse/api/paper/start');
});

test('SR-004 uses separate settings and bankroll, even when the engine is restarted',async t=>{
  const {engine,source,sourceStore,store,venue,clock}=fixture(t);
  assert.equal(store.account('paper').balance,10000);
  assert.equal(store.account('paper').running,false);
  engine.configure('paper',{...store.account('paper').config,baseAmount:30,maxDoublings:4,minPrice:.6,maxPrice:.9,stopLoss:120});
  const reopened=new StreakReverseEngine(store,venue,{source,now:clock});
  const a=reopened.snapshot().accounts.paper;
  assert.equal(a.config.baseAmount,10);assert.equal(a.config.maxDoublings,0);
  assert.equal(a.config.minPrice,.40);assert.equal(a.config.maxPrice,.65);
  assert.equal(a.config.stopLoss,120);assert.equal(a.fixedStake,true);
  assert.equal(reopened.strategyVersion,'SR-004');
  assert.equal(sourceStore.account('paper').config.maxPrice,.7);
  assert.equal(sourceStore.account('paper').balance,1000);
  await assert.rejects(reopened.start('live'),/不支持此交易模式/);
});

test('the fixed budget respects the price floor, hard cap, entry window, and its own losing-fill cooldown',async t=>{
  const {engine,store,sourceStore,result,market}=fixture(t);
  for(const offset of [300,600,900])result(round-offset,'DOWN');
  await engine.start('paper');
  market(round,.39);await engine.attempt('paper');
  assert.equal(store.entryBlock('paper',round).code,'BEST_ASK_BELOW_MIN_PRICE');
  market(round,.66);await engine.attempt('paper');
  assert.equal(store.entryBlock('paper',round).code,'MAX_PRICE_BELOW_BEST_ASK');
  market(round,.65);await engine.attempt('paper');await engine.attempt('paper');
  const first=store.orderForRound('paper',round);
  assert.equal(first.direction,'UP');assert.equal(first.strategyVersion,'SR-004');
  assert.equal(first.budget,10);assert.equal(first.priceLimit,.65);
  assert.match(first.entryReason,/紧邻前三场同向/);
  assert.equal(store.orderCount('paper'),1);assert.equal(sourceStore.orderCount('paper'),0);
  market(round+300);result(round,'DOWN');await engine.attempt('paper');
  assert.equal(store.entryBlock('paper',round+300).code,'PREVIOUS_REVERSE_COOLDOWN');
  result(round+300,'DOWN');market(round+600,.65,21);await engine.attempt('paper');
  assert.equal(store.entryBlock('paper',round+600).code,'ENTRY_WINDOW_CLOSED');
  result(round+600,'DOWN');market(round+900);await engine.attempt('paper');
  assert.equal(store.orderForRound('paper',round+900).budget,10);
  assert.equal(store.orderForRound('paper',round+900).doubling,0);
  assert.equal(store.prediction(first.id),null);
});

test('live SR-004 shares the paper strategy checks and uses only its own confirmed fills for cooldown',async t=>{
  const {engine:paper,source,result,market,clock}=fixture(t);
  const ledger=new Store(':memory:');t.after(()=>ledger.close());
  paper.configure('paper',{...paper.store.account('paper').config,stopLoss:120,maxAmount:40});
  const submissions=[];
  let authenticated=false;
  const venue={readiness:()=>({enabled:true,configured:true,authenticated}),balance:async()=>1000,
    buy:async (order,quote,canSubmit)=>{
      assert.ok(canSubmit());
      submissions.push({order,quote});
      return {ok:true,orderId:'confirmed-later'};
    },
    reconcile:async ()=>submissions[0].quote,resolution:async()=>null,
  };
  const live=new StreakReverseEngine(ledger,venue,{source,mode:'live',now:clock,initialConfig:paper.store.account('paper').config});
  const config=ledger.account('live').config;
  assert.equal(live.strategyVersion,paper.strategyVersion);assert.equal(live.history,paper.history);
  assert.equal(live.snapshot().accounts.live.fixedStake,true);
  assert.equal(live.snapshot().accounts.live.waitForReversal,false);
  assert.equal(ledger.account('live').running,false);assert.equal(ledger.account('live').balance,0);
  assert.equal(config.stopLoss,120);assert.equal(config.maxAmount,40);
  assert.deepEqual(live.modes,['live']);
  assert.equal(apiPath('live/start','/streak-reverse-live'),'/streak-reverse-live/api/live/start');
  await assert.rejects(live.start('paper'),/不支持此交易模式/);
  await assert.rejects(live.start('live'),/连接此页面的交易钱包/);
  authenticated=true;
  await live.start('live');await paper.start('paper');
  for(const offset of [300,600])result(round-offset,'DOWN');
  const setMarkets=(...args)=>{market(...args);live.market=paper.market;live.books=paper.books;};
  const attempt=()=>Promise.all([paper.attempt('paper'),live.attempt('live')]);
  setMarkets(round);await attempt();assert.equal(submissions.length,0);
  result(round-900,'DOWN');
  for(const [price,code] of [[.39,'BEST_ASK_BELOW_MIN_PRICE'],[.66,'MAX_PRICE_BELOW_BEST_ASK']]){
    setMarkets(round,price);await attempt();
    assert.equal(ledger.entryBlock('live',round).code,code);
    assert.equal(paper.store.entryBlock('paper',round).code,code);
  }
  setMarkets(round,.65);await attempt();await attempt();
  const {order,quote}=submissions[0],planned=paper.store.orderForRound('paper',round);
  assert.equal(submissions.length,1);
  assert.equal(order.direction,planned.direction);assert.equal(order.budget,10);
  assert.equal(order.strategyVersion,'SR-004');assert.equal(quote.priceLimit,planned.priceLimit);
  assert.equal(ledger.orderForRound('live',round).status,'confirming');
  result(round,'DOWN');
  assert.equal(live.signal(round+300).direction,'UP');
  assert.equal(paper.signal(round+300).code,'PREVIOUS_REVERSE_COOLDOWN');
  setMarkets(round+300);await live.attempt('live');assert.equal(submissions.length,1);
  // Fake reconciliation supplies the confirmed fill before testing its cooldown.
  await live.settleInOrder();
  assert.equal(ledger.orderForRound('live',round).status,'open');
  await attempt();
  assert.equal(ledger.entryBlock('live',round+300).code,'PREVIOUS_REVERSE_COOLDOWN');
  assert.equal(paper.store.entryBlock('paper',round+300).code,'PREVIOUS_REVERSE_COOLDOWN');
  result(round+300,'DOWN');setMarkets(round+600,.65,21);await attempt();
  assert.equal(ledger.entryBlock('live',round+600).code,'ENTRY_WINDOW_CLOSED');
  result(round+600,'DOWN');setMarkets(round+900);await attempt();
  assert.equal(submissions.length,2);assert.equal(submissions[1].order.budget,10);
  assert.equal(ledger.orderCount('paper'),0);
});

test('SR-002 checks only the adjacent pair and prioritizes its official results',t=>{
  const {engine,source,sourceStore,result}=fixture(t,2);
  result(round-900,'UP');result(round-300,'UP');
  assert.equal(engine.signal().direction,null);
  sourceStore.saveRoundPrediction({round:round-600,conditionId:'c'+(round-600),open:100,close:101,outcome:'UP',
    oracleWindow:60,source:'polymarket_crypto_price',observedAt:round*1000-1000});
  assert.equal(engine.signal().direction,'DOWN');
  assert.match(engine.signal().message,/紧邻前两场同向.*预计/);
  assert.ok(!engine.signal().message.includes('#'+(round-900)));
  result(round-600,'DOWN');
  assert.equal(engine.signal().code,'STREAK_REVERSE_NO_SIGNAL');
  result(round-600,null,'void');
  assert.equal(engine.signal().direction,null);
  assert.equal(engine.history,source.history);
  assert.equal(apiPath('events?chart=1','/streak-reverse-two'),'/streak-reverse-two/api/events?chart=1');
});

test('SR-002 trades an exact pair, skips one round after its own losing fill and keeps its own bankroll',async t=>{
  const {engine,source,store,result,market,venue,clock}=fixture(t,2);
  const threeStore=new Store(':memory:');t.after(()=>threeStore.close());
  const three=new StreakReverseEngine(threeStore,venue,{source,now:clock});
  assert.equal(engine.snapshot().accounts.paper.streakRounds,2);
  assert.equal(three.snapshot().accounts.paper.streakRounds,3);
  assert.equal(store.account('paper').running,false);
  engine.configure('paper',{...store.account('paper').config,stopLoss:120});
  assert.equal(threeStore.account('paper').config.stopLoss,1000);
  result(round-900,'UP');result(round-600,'DOWN');result(round-300,'DOWN');
  assert.equal(three.signal().code,'PREVIOUS_REVERSE_COOLDOWN');
  await engine.start('paper');
  for(const [price,code] of [[.39,'BEST_ASK_BELOW_MIN_PRICE'],[.66,'MAX_PRICE_BELOW_BEST_ASK']]){
    market(round,price);await engine.attempt('paper');
    assert.equal(store.entryBlock('paper',round).code,code);
  }
  market(round,.65);await engine.attempt('paper');await engine.attempt('paper');
  const order=store.orderForRound('paper',round);
  assert.equal(order.strategyVersion,'SR-002');
  assert.equal(order.signalRule,'previous_two_round_streak_reverse');
  assert.equal(order.direction,'UP');assert.equal(order.budget,10);assert.equal(order.priceLimit,.65);
  assert.equal(store.orderCount('paper'),1);
  assert.equal(threeStore.orderCount('paper'),0);assert.equal(threeStore.account('paper').balance,10000);
  result(round,'DOWN');market(round+300);await engine.attempt('paper');
  const skipped=store.entryBlock('paper',round+300);
  assert.equal(skipped.code,'PREVIOUS_REVERSE_COOLDOWN');assert.match(skipped.message,/最近两场/);
  result(round+300,'DOWN');market(round+600);await engine.attempt('paper');
  assert.equal(store.orderForRound('paper',round+600).budget,10);
  assert.equal(store.orderCount('paper'),2);
  await assert.rejects(engine.start('live'),/不支持此交易模式/);
});

test('SR-005 trades once in a continuing streak, rechecks reversal forecasts and counts the first reverse round',async t=>{
  const {engine,store,source,sourceStore,result,market,venue,clock}=fixture(t,3,true);
  result(round-900,'DOWN');result(round-600,'UP');result(round-300,'UP');
  assert.equal(engine.signal().direction,null);
  result(round-900,'UP');
  await engine.start('paper');
  market(round,.66);await engine.attempt('paper');
  assert.equal(store.orderCount('paper'),0);
  market(round,.65);await engine.attempt('paper');
  assert.equal(store.orderForRound('paper',round).strategyVersion,'SR-005');
  assert.equal(store.orderForRound('paper',round).direction,'DOWN');
  for(const offset of [0,300,600]){
    result(round+offset,'UP');market(round+offset+300);await engine.attempt('paper');
    assert.equal(store.entryBlock('paper',round+offset+300).code,'STREAK_REVERSE_WAIT_REVERSAL');
  }
  const reopened=new StreakReverseEngine(store,venue,{source,now:clock,waitForReversal:true});
  assert.equal(reopened.signal(round+900).code,'STREAK_REVERSE_WAIT_REVERSAL');
  result(round+900,null,'void');
  assert.equal(engine.signal(round+1200).code,'STREAK_REVERSE_WAIT_REVERSAL');
  const saveDownPrediction=start=>sourceStore.saveRoundPrediction({round:start,conditionId:'c'+start,open:101,close:100,
    outcome:'DOWN',oracleWindow:60,source:'polymarket_crypto_price',observedAt:(start+300)*1000});
  saveDownPrediction(round+1200);
  assert.equal(engine.signal(round+1500).code,'STREAK_REVERSE_RECOUNT');
  result(round+1200,'UP');
  assert.equal(engine.signal(round+1500).code,'STREAK_REVERSE_WAIT_REVERSAL');
  for(const offset of [1500,1800]){
    result(round+offset,'DOWN');market(round+offset+300);await engine.attempt('paper');
    assert.equal(store.entryBlock('paper',round+offset+300).code,'STREAK_REVERSE_RECOUNT');
  }
  saveDownPrediction(round+2100);
  market(round+2400);await engine.attempt('paper');
  assert.equal(store.orderForRound('paper',round+2400).direction,'UP');
  assert.equal(store.orderCount('paper'),2);
});

test('an SR-005 winning fill can itself be the reversal and its final direction wins over stale forecasts',async t=>{
  const {engine,store,sourceStore,result,market}=fixture(t,3,true);
  for(const offset of [300,600,900])result(round-offset,'UP');
  await engine.start('paper');market(round);await engine.attempt('paper');
  const fill=store.orderForRound('paper',round);
  store.saveOrder({...fill,status:'won'});
  sourceStore.saveRoundPrediction({round,conditionId:'c'+round,open:100,close:101,outcome:'UP',
    oracleWindow:60,source:'polymarket_crypto_price',observedAt:(round+300)*1000});
  result(round+300,'UP');result(round+600,'UP');
  assert.equal(engine.signal(round+900).code,'STREAK_REVERSE_NO_SIGNAL');
  result(round+900,'UP');
  assert.equal(engine.signal(round+1200).direction,'DOWN');
});

test('upgrading SR-002 keeps the bankroll, risk configuration, session and old orders',async t=>{
  const {engine,store,source,result,market,venue,clock}=fixture(t,2);
  engine.configure('paper',{...store.account('paper').config,stopLoss:120});
  for(const offset of [300,600,900])result(round-offset,'UP');
  await engine.start('paper');market(round);await engine.attempt('paper');
  const before=store.account('paper');
  result(round,'UP');
  const updated=new StreakReverseEngine(store,venue,{source,now:clock,waitForReversal:true});
  assert.deepEqual(store.account('paper'),before);
  assert.equal(store.orderForRound('paper',round).strategyVersion,'SR-002');
  assert.equal(updated.snapshot().strategyVersion,'SR-005');
  assert.equal(updated.snapshot().accounts.paper.waitForReversal,true);
  assert.equal(updated.signal(round+300).direction,'DOWN');
});

test('upgrading the entry window keeps the wait started by an SR-003 fill',async t=>{
  const {engine,store,source,result,market,venue,clock}=fixture(t,3,true);
  engine.strategyVersion=store.registerStrategyVersion({id:'SR-003',name:'Legacy',rules:'Legacy'});
  for(const offset of [300,600,900])result(round-offset,'UP');
  await engine.start('paper');market(round);await engine.attempt('paper');
  assert.equal(store.orderForRound('paper',round).strategyVersion,'SR-003');
  result(round,'UP');
  const upgraded=new StreakReverseEngine(store,venue,{source,now:clock,waitForReversal:true});
  assert.equal(upgraded.signal(round+300).code,'STREAK_REVERSE_WAIT_REVERSAL');
  result(round+300,'DOWN');
  assert.equal(upgraded.signal(round+600).code,'STREAK_REVERSE_RECOUNT');
});
