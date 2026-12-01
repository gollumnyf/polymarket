import {EventEmitter} from 'node:events';

export function oracleSpec(config) {
  if (!config || config.asset?.toLowerCase() !== 'btc') throw new Error('缺少本场 BTC 预言机配置');
  if (config.twapEnabled === true && [30, 60].includes(Number(config.twapLookbackSeconds))) {
    const seconds = Number(config.twapLookbackSeconds);
    return { topic: seconds === 60 ? 'price.crypto.twap' : null,
      seconds, label: `Polymarket · Chainlink TWAP ${seconds}s` };
  }
  if (config.twapEnabled === false) return { topic: 'price.crypto', seconds: 0, label: 'Polymarket · Chainlink BTC/USD' };
  throw new Error('本场预言机类型暂不支持，暂停价格信号');
}

export function decodePriceFrame(frame, spec, now = Date.now()) {
  if (!spec.topic || frame?.v !== 1 || frame.channel !== spec.topic ||
    frame.payload?.symbol !== 'btcusd' || frame.payload.source !== 'chainlink') return [];
  if (spec.seconds && frame.payload.window_seconds !== spec.seconds) return [];
  const ticks = Array.isArray(frame.payload.data) ? frame.payload.data : [frame.payload];
  return ticks.map(tick => ({ time: tick?.timestamp, price: Number(tick?.full_accuracy_value ?? tick?.value) }))
    .filter(t => Number.isFinite(t.price) && t.price > 0 && Number.isFinite(t.time) &&
      t.time > now - 7200000 && t.time <= now + 2000).sort((a, b) => a.time - b.time);
}

export function polyBoltCredentials(env = process.env) {
  const apiKey = env.POLYBOLT_CLOB_API_KEY?.trim();
  const secret = env.POLYBOLT_CLOB_API_SECRET?.trim();
  const passphrase = env.POLYBOLT_CLOB_API_PASSPHRASE?.trim();
  const chainlinkKey = env.POLYBOLT_CHAINLINK_API_KEY?.trim();
  return apiKey && secret && passphrase && chainlinkKey ? { auth: { apiKey, secret, passphrase }, chainlinkKey } : null;
}

const MAX_QUOTE_AGE_MS = 6000;
const HISTORY_POLL_MS = 1500;

// Polymarket's website uses this timestamped history seed while PolyBolt is unavailable.
// Only enable the verified BTC 60 s TWAP query; other oracles cannot use these quotes.
async function readTwapHistory(fetchImpl, now, signal) {
  const start = Math.floor((now - 12000) / 1000) * 1000;
  const end = (Math.floor(now / 300000) + 1) * 300000;
  const params = new URLSearchParams({ symbol: 'BTC', variant: 'fiveminute',
    eventStartTime: new Date(start).toISOString(), endDate: new Date(end).toISOString(),
    historySeed: 'true', twapEnabled: 'true', twapLookbackSeconds: '60' });
  const response = await fetchImpl('https://polymarket.com/api/crypto/price-history?' + params, { signal });
  if (!response.ok) {
    const retryAfter = response.headers.get('Retry-After');
    const retryMs = /^\d+(\.\d+)?$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
    const delay = response.status === 429 ? Math.max(5000, retryMs || 0) : response.status === 403 ? 30000 : 0;
    throw Object.assign(new Error(`HTTP ${response.status}`), { delay });
  }
  const data = await response.json();
  if (!Array.isArray(data)) throw new Error('返回格式无效');
  return data.map(tick => ({ time: tick?.timestamp, price: tick?.value }))
    .filter(point => Number.isSafeInteger(point.time) && point.time >= start &&
      Number.isFinite(point.price) && point.price > 0)
    .sort((a, b) => a.time - b.time);
}

export class PolymarketPriceFeed extends EventEmitter {
  constructor({ now = () => Date.now(), socketFactory = url => new WebSocket(url), historyFetch = fetch,
    credentials = polyBoltCredentials() } = {}) {
    super();this.now = now; this.socketFactory = socketFactory; this.socket = null;
    this.spec = null; this.round = null; this.latest = null; this.queue = []; this.nextConnectAt = 0;
    this.readers = new WeakMap(); this.acceptedCount=0; this.topicSince=null;
    this.points = new Map();
    this.lastFreshAt = 0; this.credentials = credentials; this.socketError = null;
    this.historyFetch = historyFetch; this.historyTask = null;
    this.nextHistoryAt = 0; this.historyError = null; this.latestTransport = null; this.generation = 0;
  }
  connect(spec,round=null) {
    if(round!=null&&this.round!=null&&(round<this.round||(round===this.round&&this.spec?.topic!==spec.topic)))return false;
    if(round!=null)this.round=round;
    if (this.spec?.topic !== spec.topic) {
      this.topicSince=this.spec&&round!=null?round*1000:null;
      this.close(); this.latest = null; this.points.clear(); this.nextConnectAt = 0;
      this.latestTransport = null; this.socketError = null;
    }
    this.spec = spec;
    const now = this.now();
    if (!this.credentials || now < this.nextConnectAt ||
      (this.socket && now - this.lastFreshAt >= (this.latestTransport === 'polybolt' ? MAX_QUOTE_AGE_MS : 2500)))
      this.pollHistory(spec);
    if (!spec.topic || !this.credentials) return true;
    // A replacement socket gets its own grace period; cached ticks predate it.
    if(this.socket&&now-this.lastFreshAt>15000)this.closeSocket();
    if (this.socket || this.now() < this.nextConnectAt) return true;
    const socket = this.socketFactory('wss://ws-live-v2.polymarket.com/ws');
    this.socket = socket; this.lastFreshAt = this.now();
    let authed = false, subscribed = false;
    const fail = (message, delay) => {
      if (this.socket !== socket) return;
      this.socketError = message;
      this.closeSocket();
      this.nextConnectAt = this.now() + delay;
      this.pollHistory(spec);
    };
    socket.addEventListener('open', () => {
      if (this.socket !== socket) return;
      socket.send(JSON.stringify({ op: 'auth', rid: 'auth', auth: this.credentials.auth,
        chainlink_api_key: this.credentials.chainlinkKey }));
    });
    socket.addEventListener('message', event => {
      if (this.socket !== socket) return;
      try {
        const frame = JSON.parse(String(event.data));
        if (frame?.op === 'error') {
          const code = ['auth_required', 'auth_expired', 'auth_invalid', 'auth_unavailable', 'chainlink_key_required',
            'bad_filter', 'provider_required'].includes(frame.code) ? frame.code : '请求被拒绝';
          fail(code, ['auth_invalid', 'chainlink_key_required', 'bad_filter'].includes(code) ? 30000 : 3000);
          return;
        }
        if (frame?.op === 'authed' && frame.rid === 'auth' && !authed) {
          authed = true;
          const filter = { symbol: 'btcusd', provider: 'chainlink' };
          if (spec.seconds) filter.window_seconds = spec.seconds;
          socket.send(JSON.stringify({ op: 'subscribe', rid: 'btc', subscriptions: [{ channel: spec.topic, filter }] }));
          return;
        }
        if (frame?.op === 'subscribed' && frame.rid === 'btc' && authed && frame.channel === spec.topic) {
          if (frame.provider !== 'chainlink') fail('服务端确认的供应商不是 Chainlink', 30000);
          else subscribed = true;
          return;
        }
        if (!subscribed) return;
        const now = this.now(), points = decodePriceFrame(frame, spec, now);
        if (points.some(point => point.time >= now - MAX_QUOTE_AGE_MS && (this.topicSince == null || point.time >= this.topicSince))) {
          this.lastFreshAt = now;
          this.socketError = null;
          this.historyTask?.abort();
        }
        this.publish(points, spec, 'polybolt');
      } catch { /* Ignore malformed frames. */ }
    });
    socket.addEventListener('error', () => fail('连接失败', 2000));
    socket.addEventListener('close', event => fail(`连接关闭 ${event.code}`, event.code === 4001 || event.code === 4008 ? 30000 : 2000));
    return true;
  }
  isFresh(now) {
    return this.latest && now - this.latest.time <= MAX_QUOTE_AGE_MS && this.latest.time <= now + 2000;
  }
  publish(points, spec, transport) {
    const now = this.now(), accepted = [];
    for (const point of points) {
      if (point.time > now + 2000 || (this.topicSince != null && point.time < this.topicSince)) continue;
      if (this.latest && point.time <= this.latest.time) continue;
      this.latest = point; this.latestTransport = transport;
      this.queue.push({ ...point, oracleWindow: spec.seconds }); this.acceptedCount++;
      this.points.set(point.time, point.price); accepted.push(point);
    }
    if (!accepted.length) return;
    for (const time of this.points.keys()) if (time < now - 7200000) this.points.delete(time);
    if (this.queue.length > 7200) this.queue = this.queue.slice(-7200);
    this.emit('price', { ...this.latest, oracleWindow: spec.seconds }, accepted);
  }
  pollHistory(spec) {
    const now = this.now();
    if (spec.seconds !== 60 || !this.historyFetch || this.historyTask || now < this.nextHistoryAt) return;
    const controller = new AbortController();
    this.historyTask = controller;
    this.nextHistoryAt = now + HISTORY_POLL_MS;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(2500)]);
    void readTwapHistory(this.historyFetch, now, signal).then(points => {
      if (this.historyTask !== controller || this.spec?.topic !== spec.topic || signal.aborted) return;
      const fresh = points.some(point => point.time >= this.now() - MAX_QUOTE_AGE_MS && point.time <= this.now() + 2000);
      this.historyError = fresh ? null : '未返回 6 秒内有效报价';
      this.publish(points, spec, 'price_history');
    }).catch(error => {
      if (this.historyTask !== controller || controller.signal.aborted) return;
      this.historyError = error.name === 'TimeoutError' ? '请求超时' : /^(HTTP \d{3}|返回格式无效)$/.test(error.message) ? error.message : '请求失败';
      this.nextHistoryAt = Math.max(this.nextHistoryAt, this.now() + (error.delay || HISTORY_POLL_MS));
    }).finally(() => {
      if (this.historyTask === controller) this.historyTask = null;
    });
  }
  recoveryStatus(spec) {
    const status = !this.credentials ? '缺少 CLOB 或 Chainlink 凭据' : this.socketError ?? '等待新报价';
    const polyBolt = `；PolyBolt：${status}`;
    if (spec.seconds !== 60 || !this.historyFetch) return polyBolt;
    return polyBolt + `；官方 TWAP 历史接口：${this.historyError ?? '等待新报价'}`;
  }
  async fresh(spec,round=null) {
    if(this.connect(spec,round)===false)throw new Error('Official price feed moved to another round or oracle');
    if (!spec.topic) throw new Error(`${spec.label} 尚无对应的 PolyBolt 实时报价频道`);
    const generation = this.generation;
    const invalidated = () => this.generation !== generation || this.spec?.topic !== spec.topic || (round != null && this.round !== round);
    const deadline = Date.now() + 6000;
    do {
      if(invalidated())throw new Error('Official price feed moved to another round or oracle');
      if (this.isFresh(this.now()))
        return { ...this.latest, transport: this.latestTransport };
      this.connect(spec,round);
      await new Promise(resolve => setTimeout(resolve, 100));
    } while (Date.now() < deadline);
    if (invalidated()) throw new Error('Official price feed moved to another round or oracle');
    const status = this.recoveryStatus(spec);
    if(!this.latest)throw new Error(`${spec.label} 等待 6000 毫秒后仍未收到有效报价${status || `；WebSocket readyState=${this.socket?.readyState??'未创建'}`}`);
    const age=this.now()-this.latest.time;
    if(age>6000)throw new Error(`${spec.label} 报价过期：距今 ${age} 毫秒，允许最大 6000 毫秒${status}`);
    if(this.latest.time>this.now()+2000)throw new Error(`${spec.label} 报价时间超前 ${this.latest.time-this.now()} 毫秒，允许最大 2000 毫秒`);
    throw new Error(`${spec.label} 未能在 6000 毫秒等待窗口内提供有效报价；WebSocket readyState=${this.socket?.readyState??'未创建'}`);
  }
  drain(consumer) {
    const unread=this.acceptedCount-(this.readers.get(consumer)??0);
    this.readers.set(consumer,this.acceptedCount);
    return this.queue.slice(Math.max(0,this.queue.length-unread));
  }
  recent(count=2){return [...this.points.entries()].slice(-count).map(([time,price])=>({time,price}));}
  pointAt(time) { return this.points.get(time) ?? null; }
  closeSocket() {
    const socket = this.socket; this.socket = null;
    if (socket && socket.readyState < 2) socket.close();
  }
  close() {
    this.generation++;
    this.closeSocket();
    this.historyTask?.abort();
    this.historyTask = null;
    this.historyError = null;
  }
}
