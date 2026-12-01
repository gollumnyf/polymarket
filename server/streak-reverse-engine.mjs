import {PreviousDirectionEngine} from './previous-direction-engine.mjs';
import {ROUND_SECONDS,roundStart} from './strategy.mjs';
import {STREAK_REVERSE_VERSION,TWO_ROUND_STREAK_REVERSE_VERSION,REVERSAL_WAIT_STREAK_VERSION} from './strategy-versions.mjs';

const fixedConfig={baseAmount:10,maxDoublings:0,minPrice:.40,maxPrice:.65};
const strategies={
  2:{version:TWO_ROUND_STREAK_REVERSE_VERSION,label:'两场',rule:'previous_two_round_streak_reverse',offsets:[2]},
  3:{version:STREAK_REVERSE_VERSION,label:'三场',rule:'previous_three_round_streak_reverse',offsets:[3,2]},
};
const reversalStrategy={...strategies[3],version:REVERSAL_WAIT_STREAK_VERSION,rule:'previous_three_round_streak_reverse_wait'};

export class StreakReverseEngine extends PreviousDirectionEngine{
  constructor(store,venue,{source,marketStore,now,streakRounds=3,waitForReversal=false,mode='paper',initialConfig}){
    if(!['paper','live'].includes(mode)||mode==='live'&&(streakRounds!==3||waitForReversal))throw Error('不支持此同向反买模式');
    if(streakRounds!==3&&(streakRounds!==2||waitForReversal))throw Error('不支持此同向反买场数');
    super(store,venue,{mode,repeatAfterLoss:false,marketStore,previousMarketStore:source.store,now});
    this.source=source;
    this.history=source.history;
    this.streakRounds=streakRounds;
    this.waitForReversal=waitForReversal;
    this.streakStrategy=waitForReversal?reversalStrategy:strategies[streakRounds];
    const {version}=this.streakStrategy;
    store.transaction(()=>{
      const initialized=store.db.prepare('SELECT 1 FROM strategy_versions WHERE id IN (?,?,?)')
        .get(version.id,version.legacyId??version.id,waitForReversal?TWO_ROUND_STREAK_REVERSE_VERSION.id:version.id);
      if(!initialized){
        const account=store.account(mode);
        const config={...account.config,...fixedConfig,stopLoss:initialConfig?.stopLoss??1000,
          maxAmount:initialConfig?.maxAmount??account.config.maxAmount};
        store.saveAccount(mode==='paper'?{...account,balance:10000,startingBalance:10000,
          config:{...config,initialBalance:10000}}:{...account,config});
      }
      this.strategyVersion=store.registerStrategyVersion(version);
    });
  }
  configure(mode,input){return super.configure(mode,{...input,...fixedConfig});}
  nextAmount(){return fixedConfig.baseAmount;}
  resetStakeCycle(account){return account;}
  executionAccount(account){return {...account,losses:0,stakeLosses:0,stakeLabel:'固定投入'};}
  isPreviousStakeCycle(){return true;}
  positionStatus(){return '本场持仓中，等待官方结算';}

  // The source engine owns the forecast fetch and the Chainlink price archive.
  collectPriceTicks(){}
  pollSpot(){}
  refreshPreviousPrediction(){
    this.source.collectPriceTicks();
    return this.source.refreshPreviousPrediction();
  }
  getRoundPrediction(round,order){return this.source.getRoundPrediction(round,order);}
  async tick(){
    this.spot=this.source.spot;
    if(this.source.errors.spot)this.errors.spot=this.source.errors.spot;
    else delete this.errors.spot;
    return super.tick();
  }

  filledMarketResult(fill){
    const result=this.marketResult(fill.round);
    if(['official','official_void'].includes(result.source))return result;
    if(fill.status==='void')return {round:fill.round,direction:null,source:'official_void'};
    if(fill.status==='won'||fill.status==='lost')return {round:fill.round,source:'official',
      direction:fill.status==='won'?fill.direction:fill.direction==='UP'?'DOWN':'UP'};
    return result;
  }

  firstReversal(fill,start,filledResult){
    if(filledResult.direction===fill.direction)return fill.round;
    // Seek only stored candidates, so downtime or missing markets do not turn into per-round lookups.
    const candidates=new Set(),since=fill.round+ROUND_SECONDS;
    for(const store of [this.store,this.previousMarketStore,this.marketStore].filter(Boolean)){
      const rows=store.db.prepare(`SELECT round FROM round_history WHERE round>=$since AND round<$before AND
        (result=$direction OR (open>0 AND close>0 AND (CASE WHEN close>=open THEN 'UP' ELSE 'DOWN' END)=$direction))
        UNION SELECT round FROM round_predictions WHERE round>=$since AND round<$before AND outcome=$direction`)
        .all({$since:since,$before:start,$direction:fill.direction});
      for(const row of rows)candidates.add(row.round);
    }
    if(this.marketStore){
      const rows=this.marketStore.db.prepare('SELECT round FROM range_votes WHERE round>=? AND round<? AND outcome=?')
        .all(since,start,fill.direction);
      for(const row of rows)candidates.add(row.round);
    }
    return [...candidates].sort((a,b)=>a-b).find(round=>this.marketResult(round).direction===fill.direction)??null;
  }

  signal(start=roundStart(this.now())){
    const {label,offsets,version}=this.streakStrategy;
    const signal=super.signal(start,{repeatAfterLoss:!this.waitForReversal,
      pauseOnFirstPair:!this.waitForReversal&&this.streakRounds===3,lossCooldownRounds:this.streakRounds});
    let filledResult;
    if(this.waitForReversal){
      const {session}=this.store.account(this.mode);
      const [fill]=this.store.recentFilledOrders(this.mode,session,1,{
        beforeRound:start,strategyVersions:[version.id,version.legacyId]});
      if(fill){
        filledResult=this.filledMarketResult(fill);
        const reversal=this.firstReversal(fill,start,filledResult);
        if(reversal==null)return {...signal,direction:null,code:'STREAK_REVERSE_WAIT_REVERSAL',
          message:`场次 #${fill.round} 已反买 ${fill.direction}，等待该场或之后首次出现 ${fill.direction} 结果；等待期间暂停新单`};
        if(start-3*ROUND_SECONDS<reversal)return {...signal,direction:null,code:'STREAK_REVERSE_RECOUNT',
          message:`从反向场次 #${reversal} 重新计数，等待形成连续三场同向`};
      }
    }
    if(signal.code)return signal;
    const previous=offsets.map(offset=>{
      const round=start-offset*ROUND_SECONDS;
      return round===filledResult?.round?filledResult:this.marketResult(round);
    });
    const rounds=[...previous,{round:signal.round,direction:signal.previousDirection,source:signal.source}];
    const evidence=rounds.map(r=>`#${r.round} ${r.direction?r.direction+(r.source==='official'?'（官方）':'（预计）'):r.source==='official_void'?'作废':'待定'}`).join('、');
    if(previous.some(r=>r.direction!==signal.previousDirection))
      return {...signal,direction:null,code:'STREAK_REVERSE_NO_SIGNAL',message:`紧邻前${label}尚未全部同向：${evidence}；本场暂不买入`};
    return {...signal,message:`紧邻前${label}同向：${evidence}；本场反买 ${signal.direction}`};
  }
  orderSignalFields(account,start){
    return {...super.orderSignalFields(account,start),signalRule:this.streakStrategy.rule};
  }
  snapshot(){
    const snapshot=super.snapshot();
    const account=snapshot.accounts[this.mode];
    account.fixedStake=true;
    account.streakRounds=this.streakRounds;
    account.waitForReversal=this.waitForReversal;
    return {...snapshot,strategy:this.streakStrategy.rule,
      previousRoundPrediction:this.source.store.roundPrediction(snapshot.round-ROUND_SECONDS)};
  }
}
