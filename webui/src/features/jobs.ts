import { copyText, readJSON } from '../api';
import { tr, translateTree, localizedAPIMessage, setText, setDate } from '../i18n';
import { jobMessages } from './jobs-messages';
import { scrollBehavior } from './reading';
import { validateNumericField } from './numeric-fields';

export interface JobConfig {
  [key: string]: string | number;
  name: string; mode: string; failure_policy: string; selection: string; profile: string; endpoint: string; ingress: string; password: string;
  target_url: string; size: number; concurrency: number; timeout: string;
  refresh_interval: string; session_ttl: string; session_idle_timeout: string; max_sessions: number; max_accounts_per_node: number;
  probe_batch_size: number; probe_concurrency: number; max_response_bytes: number;
  expected_status: number; body_contains: string;
}
interface SelectedNode { node: string; name?: string; duration_ms?: number; success_rate?: number; checked_at?: string }
interface JobStatus { name: string; mode: string; selection: string; candidates: number; measured: number; refreshing: boolean; selected: SelectedNode[] }
interface FailoverEvent { at: string; from_node: string; to_node: string; from_name?: string; to_name?: string; reason: string }
interface SessionInfo { binding_reason?: string; failover_count?: number; last_failover?: FailoverEvent; job: string; session: string; node: string; node_name?: string; state: string; expires_at: string; permanent?: boolean; revision: string; last_used_at?: string; active_connections?: number; reclaim_at?: string }
interface NodeCapacity { node: string; name: string; accounts: number; limit: number; available: boolean }
interface Access extends SessionInfo { failover_available?: boolean; proxy_url?: string; concurrency: number; timeout: string }
interface SessionPage { sessions: SessionInfo[]; pagination: { page: number; total_items: number; total_pages: number } }

function validFailover(s: SessionInfo): boolean {
  if(s.binding_reason!==undefined && typeof s.binding_reason!=="string") return false;
  if(s.failover_count!==undefined&&(!Number.isSafeInteger(s.failover_count)||s.failover_count<0))return false;
  const e=s.last_failover;if(e===undefined)return true;
  return !!e&&typeof e.at==='string'&&Number.isFinite(Date.parse(e.at))&&typeof e.from_node==='string'&&typeof e.to_node==='string'&&typeof e.reason==='string'
    &&(e.from_name===undefined||typeof e.from_name==='string')&&(e.to_name===undefined||typeof e.to_name==='string');
}

function readJobStatuses(data: {jobs: JobStatus[]}): JobStatus[] {
  if (!Array.isArray(data.jobs) || data.jobs.some(j => !j || typeof j.name !== 'string'
      || !['pooled','pinned'].includes(j.mode) || !['manual','auto'].includes(j.selection)
      || typeof j.refreshing !== 'boolean' || !Array.isArray(j.selected)
      || j.selected.some(n => !n || typeof n.node !== 'string'
        || (n.name !== undefined && typeof n.name !== 'string')
        || (n.duration_ms !== undefined && !Number.isFinite(n.duration_ms))
        || (n.success_rate !== undefined && !Number.isFinite(n.success_rate))))) {
    throw new Error(tr('服务器响应格式无效，请重试。'));
  }
  return data.jobs;
}

class JobAPIError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

const defaults: JobConfig = {name:'', mode:'pinned', failure_policy:'strict', selection:'manual', profile:'', endpoint:'', ingress:'shared', password:'', target_url:'', size:0,
  concurrency:8, timeout:'15s', refresh_interval:'10m', session_ttl:'0', session_idle_timeout:'0', max_sessions:1024, max_accounts_per_node:0,
  probe_batch_size:32, probe_concurrency:4, max_response_bytes:2097152, expected_status:200, body_contains:''};
const ingressOf = (j?: Partial<JobConfig>): string => j?.ingress || (j?.endpoint ? 'endpoint' : j?.password ? 'shared' : 'direct');
const applicationSecret = (): string => Array.from(crypto.getRandomValues(new Uint8Array(24)), b=>b.toString(16).padStart(2,'0')).join('');
const esc = (value: unknown): string => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]!));
const icon = (name: string): string => `<svg class="icon" aria-hidden="true"><use href="#i-${name}"></use></svg>`;
const stateSource = (state: string): string => ({ready:'可用', paused:'已暂停', expired:'已过期', policy_changed:'配置已变更', removed:'任务已删除', unavailable:'运行时不可用'} as Record<string,string>)[state] || state;
const stateLabel = (state: string): string => tr(stateSource(state));
const bindingReasons: Record<string,string> = {
  name_retained:'节点已改名，仍使用原节点 ID。',
  name_mismatch:'原节点已改名，不再匹配名称规则。请检查订阅更新策略。',
  node_missing:'原节点 ID 已不在订阅或节点列表中。',
  blacklisted:'节点已被禁用。请检查黑名单。',
  cooldown:'节点正在冷却，稍后重试。',
  node_unavailable:'节点暂不可用。请检查健康状态。',
  profile_mismatch:'节点不符合当前 Profile 规则。',
  quality:'节点质量低于 Profile 要求。',
  benchmark_pending:'等待最新的目标测速结果。',
  benchmark_failed:'最近一次目标测速未通过。',
  port_missing:'节点没有可用的独立端口。',
};
function bindingStatus(s: SessionInfo): string {
  const reason = s.binding_reason && bindingReasons[s.binding_reason];
  return `<span class="binding-state" data-state="${esc(s.state)}">${esc(stateLabel(s.state))}</span>${reason ? `<div class="binding-reason">${esc(tr(reason))}</div>` : ''}`;
}
const continuityOptions: [string,string][] = [
  ['', '严格匹配当前规则'],
  ['rename', '改名后保留原节点'],
  ['verified', '保留改名节点并验证 AnyTLS 别名'],
];
const date = (value: string): string => value && !value.startsWith('0001-') ? new Date(value).toLocaleString(document.documentElement.lang || undefined) : '—';
const expiry = (s: SessionInfo): string => s.permanent ? tr('永久绑定') : date(s.expires_at);
const shortNodeID = (id: string): string => id.length>28 ? `${id.slice(0,17)}…${id.slice(-6)}` : id;
const durationMS = (value: string): number => {
  if (value === '0') return 0;
  const units: Record<string,number> = {ns:.000001, us:.001, 'µs':.001, 'μs':.001, ms:1, s:1000, m:60000, h:3600000};
  const parts = [...value.matchAll(/(\d+(?:\.\d*)?|\.\d+)(ns|us|µs|μs|ms|s|m|h)/g)];
  if (!parts.length || parts.map(p => p[0]).join('') !== value) return NaN;
  return parts.reduce((sum, p) => sum + Number(p[1])*units[p[2]], 0);
};

const selectionLabel = (selection: string): string => tr(selection==='auto' ? '目标测速优选' : '按节点分组选取');
const modeLabel = (mode: string): string => tr(mode==='pinned' ? '固定账号节点' : '普通轮换池');
const bindingHelp = (j?: Partial<JobConfig>): string => {
  if (!j) return tr('配置不可用，无法确认绑定策略。');
  if (j.mode==='pooled') return tr('每次新连接从应用候选池分配节点，不建立账号绑定。');
  if (ingressOf(j)==='direct') return tr('兼容接入：需通过 API 或面板创建并检查绑定，直接连接节点端口不会自动绑定。');
  return tr('新账号首次连接自动绑定，无需提前创建。仅从应用候选池分配；满额拒绝，不自动扩大候选范围。');
};

function policySummary(j?: JobConfig): string {
  if (!j || j.mode!=='pinned') return `<p class="job-policy-note">${esc(bindingHelp(j))}</p>`;
  const ttl=durationMS(j.session_ttl || '');
  const limit=j.max_accounts_per_node;
  const rows: [string,string,string?][] = [
    ['新账号接入',tr(ingressOf(j)==='direct'?'通过 API / 面板创建':'首次连接自动绑定')],
    ['新绑定有效期',Number.isFinite(ttl) ? (ttl===0 ? tr('永久 · 重启保留') : tr('{ttl} · 重启保留',{ttl:j.session_ttl})) : '—'],
    ['每节点账号上限',Number.isInteger(limit)&&limit>=0 ? (limit===0?tr('不限（按应用）'):limit===1?tr('一账号一节点（按应用）'):tr('{count} 个（按应用）',{count:limit})) : '—'],
    ['节点故障策略',tr(j.failure_policy==='failover'?'故障转移 · 自动换节点':j.failure_policy==='strict'?'严格固定 · 故障暂停':'策略未知'),j.failure_policy],
  ];
  const rule = continuityOptions.find(([key]) => key === (j.pin_continuity || ''));
  if (rule) rows.push(['订阅更新', tr(rule[1]), rule[0] || 'strict']);
  return `<dl class="job-policy-summary">${rows.map(([label,value,policy])=>`<div><dt>${esc(tr(label))}</dt><dd${policy?` data-policy="${esc(policy)}"`:''}>${esc(value)}</dd></div>`).join('')}</dl>
    <p class="job-policy-note">${esc(ingressOf(j)==='direct'?bindingHelp(j):tr('仅从应用候选池分配；满额拒绝，不自动扩大候选范围。'))}</p><p class="field-help">${esc(tr('支持手动迁移；已有绑定的到期时间以绑定列表为准。'))}</p>`;
}

declare global {
  interface Window {
    proxyFleetJobs?: JobsEditor;
    proxyFleetJobRuntime?: JobsRuntime;
    switchTab?: (name: string) => Promise<void>;
  }
}

class JobsEditor {
  private jobs: JobConfig[] = [];
  private saved = '[]';
  constructor(private mount: HTMLElement) {
    mount.innerHTML = `<section class="panel jobs-editor"><div class="panel-header"><h2 class="panel-title">应用配置</h2><button type="button" class="btn btn-sm" data-add-job>${icon('plus')}<span>添加应用</span></button></div>
      <p class="job-help">默认共用主入口：用户名是账号 ID，密码区分应用。应用 ID 决定绑定归属，换密码不换节点。</p>
      <div class="job-error" data-jobs-error role="alert"></div><div data-job-list></div></section>`;
    mount.addEventListener('click', event => { void this.click(event); });
    mount.addEventListener('input', event => this.changed(event));
    mount.addEventListener('change', event => this.changed(event));
    document.getElementById('settingsTab')?.addEventListener('input', event => { if (!mount.contains(event.target as Node)) this.syncReferences(); });
    document.getElementById('settingsTab')?.addEventListener('change', event => { if (!mount.contains(event.target as Node)) this.syncReferences(); });
    document.getElementById('settingsTab')?.addEventListener('settings-structure-change', () => this.syncReferences());
    document.addEventListener('proxyfleet:language', () => this.syncReferences());
    this.render();
  }
  load(jobs: JobConfig[]): void {
    this.jobs = (Array.isArray(jobs) ? jobs : []).map(j => ({...defaults, ...j, ingress:ingressOf(j), selection:j.selection || 'manual', failure_policy:j.failure_policy || 'strict'}));
    this.render(); this.markSaved();
  }
  markSaved(): void { this.saved = JSON.stringify(this.serialize()); }
  dirty(): boolean { return this.saved !== JSON.stringify(this.serialize()); }
  serialize(): JobConfig[] {
    return [...this.mount.querySelectorAll<HTMLElement>('[data-job-row]')].map((row, index) => {
      const result = {...this.jobs[index]};
      row.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-job-field]').forEach(input => {
        const field = input.dataset.jobField!;
        result[field] = typeof defaults[field] === 'number' ? Number(input.value) : (['body_contains','password'].includes(field) ? input.value : input.value.trim());
      });
      if(result.mode!=='pinned'||result.ingress==='direct') result.session_idle_timeout='0';
      if(result.mode!=='pinned'||result.ingress==='direct')result.failure_policy='strict';
      if (!result.pin_continuity || result.mode!=='pinned' || result.failure_policy!=='strict' || result.selection!=='manual') {
        delete result.pin_continuity;
      }
      return result;
    });
  }
  private field(job: JobConfig, index: number, key: string, label: string, help = '', bounds?: [number,number]): string {
    const id = `job-${index}-${key}`;
    const control = key==='body_contains' ? `<textarea id="${id}" class="setting-input" data-job-field="${key}" rows="2" aria-describedby="${id}-error ${id}-help">${esc(job[key])}</textarea>` : `<input id="${id}" class="setting-input" data-job-field="${key}" value="${esc(job[key])}" ${bounds ? `type="text" inputmode="numeric" data-min="${bounds[0]}" data-max="${bounds[1]}" data-step="1"` : 'type="text"'} aria-describedby="${id}-error ${id}-help" autocomplete="off">`;
    return `<div class="form-group"><label for="${id}">${label}</label>${control}
      <div id="${id}-help" class="field-help">${help}</div><div id="${id}-error" class="field-error" role="alert"></div></div>`;
  }
  private passwordField(job: JobConfig, index: number): string {
    const id=`job-${index}-password`;
    return `<div class="form-group"><label for="${id}">应用密码</label><div class="copy-row job-password-row">
      <input id="${id}" class="setting-input tt-mono" data-job-field="password" value="${esc(job.password)}" type="password" autocomplete="new-password" aria-describedby="${id}-help ${id}-error">
      <button type="button" class="btn btn-sm" data-reveal-app-password aria-controls="${id}" aria-pressed="false">显示</button>
      <button type="button" class="btn btn-sm" data-generate-app-password>生成新密码</button></div>
      <div id="${id}-help" class="field-help">16–255 字节，不可与其他应用或入口密码重复。生成后需保存才生效；更换密码不改变已有绑定。</div><div id="${id}-error" class="field-error" role="alert"></div></div>`;
  }
  private select(index: number, key: string, label: string, options: [string,string][], value: string): string {
    const id = `job-${index}-${key}`;
    return `<div class="form-group"><label for="${id}">${label}</label><select id="${id}" class="setting-input" data-job-field="${key}" aria-describedby="${id}-error${key==='failure_policy'?` job-${index}-failover-help`:key==='pin_continuity'?` job-${index}-continuity-help`:''}">${options.map(([v,l])=>`<option value="${esc(v)}" ${v===value?'selected':''}>${esc(l)}</option>`).join('')}</select><div class="field-error" id="${id}-error" role="alert"></div></div>`;
  }
  private render(): void {
    const list = this.mount.querySelector<HTMLElement>('[data-job-list]')!;
    list.innerHTML = this.jobs.length ? this.jobs.map((j,i) => `<details class="job-config-row" data-job-row ${i===this.jobs.length-1?'open':''}>
      <summary><strong data-job-title>${esc(j.name || tr('新任务'))}</strong><span data-mode="${esc(j.mode)}">${esc(modeLabel(j.mode))} / ${esc(selectionLabel(j.selection))}</span></summary>
      <div class="job-config-body"><div class="job-row-actions"><button type="button" class="btn btn-sm btn-danger" data-remove-job="${i}">${icon('trash')}<span>删除应用</span></button></div>
      <div class="job-grid">${this.field(j,i,'name','应用 ID','稳定的应用标识，1–32 位小写字母、数字、点、下划线或连字符；改名不会迁移已有绑定。')}
      ${this.select(i,'mode','连接策略',[['pooled','pooled · 新连接分配节点'],['pinned','pinned · 固定会话节点']],j.mode)}
      ${this.select(i,'selection','节点来源',[['manual','按 Profile 选节点'],['auto','目标测速优选']],j.selection)}
      ${this.select(i,'profile','候选 Profile',[],j.profile)}
      ${this.select(i,'ingress','接入方式',[['shared','统一端口 · 应用密码（推荐）'],['endpoint','独立入口（高级）'],['direct','独立节点端口（兼容）']],j.ingress)}</div>
      <fieldset class="job-fieldset" data-shared-fields><legend>统一端口接入</legend>
      <p class="field-help" data-shared-endpoint></p>${this.passwordField(j,i)}
      <p class="field-help">连接格式：账号ID:应用密码@主入口地址:端口。仅支持 HTTP / HTTPS CONNECT 和 SOCKS5 CONNECT（TCP）。主入口必须无 Profile 过滤且配置普通池用户名和密码。</p></fieldset>
      <fieldset class="job-fieldset" data-endpoint-fields><legend>独立入口（高级）</legend><div class="job-grid">${this.select(i,'endpoint','代理入口 Endpoint',[],j.endpoint)}</div>
      <p class="field-help">独立入口需启用且绑定相同 Profile，每个应用独占一个入口。pinned 使用入口用户名-session-账号ID和入口密码。</p><p class="field-help">切换已有应用的接入方式后，若绑定显示配置已变更，请在原节点更新绑定策略再恢复客户端。</p></fieldset>
      <p class="field-help" data-direct-note>独立节点端口需要 pinned 和 multi-port / hybrid；客户端必须通过 API 检查绑定，不建议新应用使用。</p>
      <p class="field-help" data-manual-note>使用 Profile 内的可用节点，不做目标测速或数量优选。这是节点来源，不表示需要手动创建账号绑定。</p>
      <p class="job-policy-note" data-binding-note></p>
      <fieldset class="job-fieldset"><legend>客户端限制</legend><div class="job-grid">
      ${this.field(j,i,'concurrency','请求并发数','由客户端执行，不是服务端全局配额。',[1,1024])}
      ${this.field(j,i,'timeout','请求超时','100ms–2m；同时用于自动测速超时。')}</div></fieldset>
      <fieldset class="job-fieldset" data-pinned-fields><legend>账号绑定设置</legend><div class="job-grid">
      ${this.select(i,'failure_policy','节点故障策略',[['strict','严格固定 · 故障暂停（默认）'],['failover','故障转移 · 保持会话 ID，自动换节点']],j.failure_policy)}
      <div class="job-continuity" data-continuity>
        ${this.select(i,'pin_continuity','订阅更新',continuityOptions,String(j.pin_continuity||''))}
        <div class="field-help" id="job-${i}-continuity-help" data-continuity-help></div>
      </div>
      ${this.field(j,i,'session_ttl','绑定有效期','0 表示永久绑定（默认）；也可填写 1m–168h。旧绑定需通过迁移操作应用新的有效期。')}
      ${this.field(j,i,'session_idle_timeout','空闲绑定回收','0 关闭（默认）；1m–720h，例如 24h。最后一条连接关闭后计时，活跃连接不会回收。回收后再次使用该 ID 可能分配其他节点。')}
      ${this.field(j,i,'max_accounts_per_node','每节点账号上限','按应用计算；0 不限，1 为一账号一节点。暂停和过期绑定仍占名额，满额拒绝分配。',[0,4096])}
      ${this.field(j,i,'max_sessions','最大账号绑定数','过期记录仍占额度；可显式释放或启用空闲回收。',[1,4096])}</div><p class="field-help" id="job-${i}-failover-help" data-failover-help>故障转移仅支持统一端口或独立入口。只在节点不可用或建连失败时换节点；同一绑定 30 秒内最多迁移一次，不续期、不突破容量。已有连接不搬迁，Cloudflare 验证不会触发故障转移。保存后对已有绑定生效，长期账号建议保持严格固定。</p></fieldset>
      <fieldset class="job-fieldset" data-auto-fields><legend>目标测速</legend><div class="job-grid">
      ${this.field(j,i,'target_url','目标 URL','HTTP(S) GET 地址，不携带登录信息，不跟随重定向。')}
      ${this.field(j,i,'size','优选节点数','最多选择多少个可用节点。',[1,64])}
      ${this.field(j,i,'refresh_interval','测速间隔','1m–24h，例如 10m。')}
      ${this.field(j,i,'probe_batch_size','每批测速节点数','必须不少于优选节点数。',[1,256])}
      ${this.field(j,i,'probe_concurrency','测速并发数','所有任务共享最多 16 个并发探测。',[1,16])}
      ${this.field(j,i,'max_response_bytes','最大响应字节数','完整读取响应，超过上限视为失败。',[1,8388608])}</div></fieldset>
      <details class="job-response-settings"><summary>响应校验</summary><div class="job-grid">
      ${this.field(j,i,'expected_status','预期状态码','自动测速与可选客户端校验使用。',[200,299])}
      ${this.field(j,i,'body_contains','响应包含文本','可选，区分正常页面与验证码等响应。')}</div></details>
      </div></details>`).join('') : '<p class="job-empty">尚未配置应用。添加应用以使用固定会话或独立抓取池。</p>';
    this.syncReferences();
    this.mount.querySelectorAll<HTMLElement>('[data-job-row]').forEach(row => this.toggle(row));
    translateTree(this.mount);
  }
  syncReferences(): void {
    const profiles = window.proxyFleetProfiles?.serialize() || [];
    const endpoints = window.proxyFleetEndpoints?.serialize() || [];
    const primary=endpoints.find(e=>e.enabled&&!e.profile);
    this.mount.querySelectorAll<HTMLElement>('[data-job-row]').forEach((row,index) => {
      this.updatePolicyCopy(row);
      row.querySelector<HTMLElement>('[data-shared-endpoint]')!.textContent=primary ? tr('共用主入口：{name} · {port}',{name:primary.name,port:primary.port}) : tr('请先配置一个启用且不绑定 Profile 的主入口。');
      for (const key of ['profile','endpoint']) {
        const select = row.querySelector<HTMLSelectElement>(`[data-job-field="${key}"]`)!;
        const selected = select.options.length ? select.value : String(this.jobs[index]?.[key] || '');
        const options: [string,string][] = key==='profile' ? [['',tr('请选择 Profile')], ...profiles.map(p=>[p.name,p.name] as [string,string])] :
          [['',tr('请选择独立入口')], ...endpoints.map(e=>[e.name,`${e.name} · ${e.port} · ${e.profile || tr('未绑定 Profile')}${e.enabled?'':` · ${tr('已停用')}`}`] as [string,string])];
        if (selected && !options.some(([v])=>v===selected)) options.push([selected,`${selected} · ${tr('不存在')}`]);
        select.innerHTML = options.map(([v,l])=>`<option value="${esc(v)}">${esc(l)}</option>`).join(''); select.value=selected;
      }
    });
  }
  private toggle(row: HTMLElement): void {
    this.updatePolicyCopy(row);
    const auto = row.querySelector<HTMLSelectElement>('[data-job-field="selection"]')!.value==='auto';
    const pinned = row.querySelector<HTMLSelectElement>('[data-job-field="mode"]')!.value==='pinned';
    const ingress=row.querySelector<HTMLSelectElement>('[data-job-field="ingress"]')!.value;
    row.querySelector<HTMLElement>('[data-direct-note]')!.hidden=ingress!=='direct';
    for (const [selector,active] of [['[data-auto-fields]',auto],['[data-pinned-fields]',pinned],['[data-shared-fields]',ingress==='shared'],['[data-endpoint-fields]',ingress==='endpoint']] as const) {
      const fields = row.querySelector<HTMLFieldSetElement>(selector)!; fields.hidden=!active; fields.disabled=!active;
    }
    row.querySelector<HTMLInputElement>('[data-job-field="session_idle_timeout"]')!.disabled=!pinned||ingress==='direct';
    const failure=row.querySelector<HTMLSelectElement>('[data-job-field="failure_policy"]')!;
    failure.disabled=!pinned||ingress==='direct';
    if(failure.disabled)failure.value='strict';
    const continuity = row.querySelector<HTMLSelectElement>('[data-job-field="pin_continuity"]')!;
    continuity.disabled = !pinned || auto || failure.value !== 'strict';
    row.querySelector<HTMLElement>('[data-continuity]')!.hidden = continuity.disabled;
    if (continuity.disabled) continuity.value = '';
    const permanent = durationMS(row.querySelector<HTMLInputElement>('[data-job-field="session_ttl"]')!.value.trim()) === 0;
    continuity.querySelector<HTMLOptionElement>('option[value="verified"]')!.disabled = !permanent || ingress === 'direct';
    const help = continuity.value === 'verified'
      ? '仅限永久绑定且仅启用一个订阅。AnyTLS 同名主机变更时，通过两个节点访问 api.ipify.org 验证出口，同时核对 DNS 和连接参数。无法验证时暂停。'
      : continuity.value === 'rename'
      ? '仅已有绑定可保留同一节点 ID。新账号仍须匹配名称，排除规则、地区、质量和黑名单始终生效。'
      : '改名后仍匹配规则就能继续使用。若名称不再匹配，严格固定会暂停该账号。';
    setText(row.querySelector<HTMLElement>('[data-continuity-help]')!, help);
    row.querySelector<HTMLElement>('[data-manual-note]')!.hidden=auto;
    const size = row.querySelector<HTMLInputElement>('[data-job-field="size"]')!;
    size.dataset.min=auto?'1':'0';
    if (auto && Number(size.value)===0) size.value='5';
    validateNumericField(size);
  }
  private updatePolicyCopy(row: HTMLElement): void {
    const value=(key:string)=>row.querySelector<HTMLSelectElement>(`[data-job-field="${key}"]`)!.value;
    const summary = row.querySelector<HTMLElement>('summary > span')!;
    summary.dataset.mode = value('mode');
    summary.textContent=`${modeLabel(value('mode'))} / ${selectionLabel(value('selection'))}`;
    row.querySelector<HTMLElement>('[data-binding-note]')!.textContent=bindingHelp({mode:value('mode'),ingress:value('ingress')});
  }
  private changed(event: Event): void {
    const input = event.target as HTMLInputElement;
    const row = input.closest<HTMLElement>('[data-job-row]'); if (!row) return;
    input.removeAttribute('aria-invalid');
    const error = document.getElementById(`${input.id}-error`); if (error) error.textContent='';
    this.mount.querySelector<HTMLElement>('[data-jobs-error]')!.textContent='';
    if (input.dataset.jobField==='ingress') {
      if(input.value!=='endpoint')row.querySelector<HTMLSelectElement>('[data-job-field="endpoint"]')!.value='';
      const password=row.querySelector<HTMLInputElement>('[data-job-field="password"]')!;
      if(input.value==='shared'&&!password.value)password.value=applicationSecret();
    }
    if (['mode','selection','ingress','failure_policy','pin_continuity','session_ttl'].includes(input.dataset.jobField || '')) this.toggle(row);
    row.querySelector<HTMLElement>('[data-job-title]')!.textContent=row.querySelector<HTMLInputElement>('[data-job-field="name"]')!.value || tr('新任务');
    this.updatePolicyCopy(row);
  }
  validate(): boolean {
    const jobs = this.serialize(), names=new Set<string>(), used=new Set<string>();
    const profiles = new Set((window.proxyFleetProfiles?.serialize() || []).map(p=>p.name));
    const endpoints = window.proxyFleetEndpoints?.serialize() || [];
    const mode=(document.getElementById('settingMode') as HTMLSelectElement).value;
    const passwords=new Set(endpoints.map(e=>e.password).filter(Boolean));
    const fail=(i:number, field:string, message:string): false => {
      const input=this.mount.querySelector<HTMLInputElement>(`#job-${i}-${field}`);
      if (input) { input.closest<HTMLDetailsElement>('[data-job-row]')!.open=true; input.closest<HTMLDetailsElement>('.job-response-settings')?.setAttribute('open',''); const fieldset=input.closest('fieldset'); if(fieldset){fieldset.hidden=false;fieldset.disabled=false;} input.setAttribute('aria-invalid','true'); document.getElementById(`${input.id}-error`)!.textContent=message; input.focus(); }
      this.mount.querySelector<HTMLElement>('[data-jobs-error]')!.textContent=message; return false;
    };
    if (jobs.length>64) return fail(0,'name',tr('最多配置 64 个任务。'));
    for (const [i,j] of jobs.entries()) {
      if (!/^[a-z0-9][a-z0-9._-]{0,31}$/.test(j.name) || names.has(j.name)) return fail(i,'name',tr('应用 ID无效或重复。'));
      names.add(j.name);
      if(!['strict','failover'].includes(j.failure_policy))return fail(i,'failure_policy',tr('请选择严格固定或故障转移。'));
      if (j.pin_continuity==='verified' && (j.ingress==='direct'||durationMS(j.session_ttl)!==0)) {
        return fail(i,'pin_continuity',tr('验证别名需要永久绑定和统一端口或独立入口。'));
      }
      if (!profiles.has(j.profile)) return fail(i,'profile',tr('请选择已配置的 Profile。'));
      if(j.password) {
        const bytes=new TextEncoder().encode(j.password).length;
        if(bytes<16||bytes>255||/[\x00-\x1f\x7f]/.test(j.password))return fail(i,'password',tr('应用密码需为 16–255 字节且不含控制字符。'));
        if(passwords.has(j.password))return fail(i,'password',tr('应用密码不可与其他应用或入口密码重复。'));
        passwords.add(j.password);
      }
      if(j.ingress==='shared') {
        const primary=endpoints.find(e=>e.enabled&&!e.profile);
        if(mode==='multi-port'||!primary||!primary.username||!primary.password)return fail(i,'ingress',tr('统一端口需要 pool / hybrid 模式，以及启用、无 Profile 过滤且有用户名和密码的主入口。'));
        if(!j.password)return fail(i,'password',tr('请生成或填写应用密码。'));
      } else if (j.ingress==='endpoint') {
        const e=endpoints.find(e=>e.name===j.endpoint);
        if (mode==='multi-port' || !e || !e.enabled || e.profile!==j.profile || used.has(j.endpoint)) return fail(i,'endpoint',tr('请选择启用且绑定相同 Profile 的独立入口；需要 pool / hybrid 模式。'));
        if (j.mode==='pinned' && (!e.username || !e.password || new TextEncoder().encode(e.username).length>118 || new TextEncoder().encode(e.password).length>255 || /[:\x00-\x1f\x7f]/.test(e.username) || /[\x00-\x1f\x7f]/.test(e.password))) return fail(i,'endpoint',tr('pinned 入口需要有效用户名和密码，请在 Endpoint 中配置。'));
        used.add(j.endpoint);
      } else if (j.ingress!=='direct'||j.mode!=='pinned'||mode==='pool') return fail(i,'ingress',tr('独立节点端口需要 pinned 和 multi-port / hybrid 模式。'));
      for (const [key,min,max] of [['concurrency',1,1024],['max_sessions',1,4096],['max_accounts_per_node',0,4096],['expected_status',200,299],['size',j.selection==='auto'?1:0,64],['probe_batch_size',j.selection==='auto'?Number(j.size):1,256],['probe_concurrency',1,16],['max_response_bytes',1,8388608]] as [string,number,number][]) {
        const n=Number(j[key]); if (!Number.isInteger(n)||n<min||n>max) return fail(i,key,tr('请输入 {min}–{max} 范围内的整数。',{min,max}));
      }
      for (const [key,min,max] of [['timeout',100,120000],['session_ttl',60000,604800000],['session_idle_timeout',60000,2592000000],['refresh_interval',60000,86400000]] as [string,number,number][]) {
        const n=durationMS(String(j[key])); if(['session_ttl','session_idle_timeout'].includes(key)&&n===0)continue; if (!Number.isFinite(n)||n<min||n>max) return fail(i,key,tr('时长无效或超出范围，请使用 ms / s / m / h。'));
      }
      if (durationMS(j.session_idle_timeout)>0 && (j.mode!=='pinned'||j.ingress==='direct')) return fail(i,'session_idle_timeout',tr('空闲回收仅支持 pinned 的统一端口或独立入口。'));
      if (j.selection==='auto' || j.target_url) {
        try { const u=new URL(j.target_url); if (!['http:','https:'].includes(u.protocol)||u.username||u.password||u.hash||j.target_url.length>4096) throw new Error(); }
        catch { return fail(i,'target_url',tr('请输入不含凭据和片段的 HTTP(S) 目标 URL。')); }
      }
      if (new TextEncoder().encode(j.body_contains).length>4096) return fail(i,'body_contains',tr('响应文本不能超过 4096 字节。'));
    }
    return true;
  }
  private async click(event: Event): Promise<void> {
    const target=event.target as Element;
    if (target.closest('[data-add-job]')) {
      this.jobs=this.serialize(); if (this.jobs.length>=64) return;
      let n=this.jobs.length+1; while(this.jobs.some(j=>j.name===`job-${n}`)) n++;
      this.jobs.push({...defaults,name:`job-${n}`,profile:window.proxyFleetProfiles?.serialize()[0]?.name||'',password:applicationSecret()});
      this.render(); this.mount.querySelector<HTMLInputElement>('[data-job-row]:last-child [data-job-field="name"]')?.focus();
    }
    const reveal=target.closest<HTMLButtonElement>('[data-reveal-app-password]');
    if(reveal) {
      const input=reveal.closest('[data-job-row]')!.querySelector<HTMLInputElement>('[data-job-field="password"]')!;
      const visible=input.type==='password'; input.type=visible?'text':'password'; setText(reveal,visible?'隐藏':'显示'); reveal.setAttribute('aria-pressed',String(visible));
      return;
    }
    const generate=target.closest<HTMLButtonElement>('[data-generate-app-password]');
    if(generate) {
      const input=generate.closest('[data-job-row]')!.querySelector<HTMLInputElement>('[data-job-field="password"]')!;
      generate.disabled=true;
      const yes=!input.value||await window.requestConfirmation?.(tr('生成新密码'),tr('保存后旧密码将失效，需要更新该应用所有客户端。账号绑定和节点不变；已有隧道不会立即关闭。'),tr('生成新密码'));
      generate.disabled=false;
      if(!yes)return;
      input.value=applicationSecret(); input.type='password';
      const reveal=generate.parentElement!.querySelector<HTMLButtonElement>('[data-reveal-app-password]')!;
      setText(reveal,'显示');reveal.setAttribute('aria-pressed','false');input.dispatchEvent(new Event('input',{bubbles:true}));
    }
    const remove=target.closest<HTMLButtonElement>('[data-remove-job]');
    if (remove) {
      const index=Number(remove.dataset.removeJob); remove.disabled=true;
      const shared=ingressOf(this.serialize()[index])==='shared';
      const yes=await window.requestConfirmation?.(tr('删除应用'),tr(shared?'保存删除后应用密码失效，已有账号绑定记录保留。请先停止该应用客户端并关闭旧连接。':'删除配置后入口恢复普通 Profile 路由。请先停止使用该任务的客户端；已有会话记录保留，可在任务页面释放。'),tr('删除'));
      if (yes) { this.jobs=this.serialize().filter((_,i)=>i!==index); this.render(); } else remove.disabled=false;
    }
    this.mount.dispatchEvent(new CustomEvent('jobs-draft-change',{bubbles:true}));
  }
}

class JobsRuntime {
  private active=false;
  private generation=0;
  private accessRevision=0;
  private readAbort?: AbortController;
  private sessionAbort?: AbortController;
  private statusAbort?: AbortController;
  private statusTimer?: number;
  private statusRetryDelay=2000;
  private accessOperation?: Promise<Access>;
  private jobs: JobStatus[]=[];
  private configs: JobConfig[]=[];
  private sessions: SessionInfo[]=[];
  private binding?: SessionInfo;
  private bindingAbort?: AbortController;
  private bindingOpener?: HTMLButtonElement;
  private bindingNodes: NodeCapacity[]=[];
  private page=1;
  private pages=0;
  private sessionTotal=0;
  private timer?: number;
  private pending=new Set<string>();
  private proxyURL='';
  constructor(private mount: HTMLElement) {
    mount.innerHTML=`<div class="job-toolbar page-heading"><h1>应用代理</h1><div class="job-actions"><button type="button" class="btn" data-jump-bindings>查看绑定</button><button type="button" class="btn" data-configure-jobs>${icon('settings')}<span>配置应用</span></button><button type="button" class="btn" data-reload-jobs>${icon('refresh')}<span>刷新状态</span></button></div></div>
      <p class="field-help" data-jobs-updated role="status"></p><div class="job-error" data-runtime-error role="alert"></div><div data-job-status-list></div>
      <section class="panel job-access"><div class="panel-header"><h2 class="panel-title">应用访问助手</h2></div><form data-job-access-form class="job-section-body">
      <div class="job-grid job-access-fields"><div class="form-group"><label for="jobAccessName">应用</label><select id="jobAccessName" class="setting-input" data-access-job></select></div>
      <div class="form-group"><label for="jobAccessSession">账号 ID</label><input id="jobAccessSession" class="setting-input" data-access-session placeholder="account-a" maxlength="128" autocomplete="off"><div class="field-help">同一应用内每个账号使用固定 ID。不同应用的相同 ID 独立；是否共享节点由每节点账号上限决定。</div></div>
      <div class="form-group"><label for="jobAccessProtocol">代理协议</label><select id="jobAccessProtocol" class="setting-input" data-access-protocol><option value="http">HTTP / HTTPS CONNECT</option><option value="socks5h">SOCKS5</option></select></div></div>
      <p class="field-help" id="jobAccessHelp" data-job-access-help></p>
      <div class="job-actions"><button type="submit" class="btn btn-primary" data-acquire-job aria-describedby="jobAccessHelp">获取入口 / 创建会话</button></div>
      <div class="job-access-result" data-access-result role="status"></div><div class="job-error" data-access-error role="alert"></div>
      <div class="form-group" data-access-output hidden><label for="jobAccessURL">代理 URI</label><div class="copy-row"><input id="jobAccessURL" type="password" class="setting-input tt-mono" readonly><button type="button" class="btn" data-reveal-job-url aria-pressed="false">显示</button><button type="button" class="btn" data-copy-job-url>${icon('copy')}<span>复制</span></button></div><div class="field-help">地址包含代理凭据。并发和请求超时由爬虫执行；已有隧道不会因会话到期而自动关闭。</div></div></form></section>
      <section class="panel job-sessions"><div class="panel-header"><h2 class="panel-title" id="bindingListTitle" tabindex="-1">账号绑定</h2><button type="button" class="btn btn-sm" data-reload-sessions>刷新会话</button></div>
      <div class="job-section-body"><div class="job-grid job-session-filters"><div class="form-group"><label for="jobSessionSearch">搜索会话 / 节点</label><input id="jobSessionSearch" class="setting-input" data-session-search type="search"></div>
      <div class="form-group"><label for="jobSessionFilter">应用筛选</label><select id="jobSessionFilter" class="setting-input" data-session-job><option value="">全部应用</option></select></div>
      <div class="form-group"><label for="jobSessionState">会话状态</label><select id="jobSessionState" class="setting-input" data-session-state><option value="">全部状态</option>${['ready','paused','expired','policy_changed','removed','unavailable'].map(s=>`<option value="${s}">${esc(stateSource(s))}</option>`).join('')}</select></div></div>
      <p class="field-help">查看列表不会创建或续期绑定。迁移或解绑前请停止该账号并关闭旧连接；已有隧道不会自动切换。</p><div class="job-error" data-session-error role="alert"></div><div data-session-list></div>
      <div class="job-pagination"><span data-session-count role="status"></span><button type="button" class="btn btn-sm" data-session-prev>上一页</button><label for="jobSessionPage">页码</label><input id="jobSessionPage" type="text" inputmode="numeric" data-min="1" value="1" class="setting-input" data-session-page><button type="button" class="btn btn-sm" data-session-go>跳转</button><button type="button" class="btn btn-sm" data-session-next>下一页</button></div></div></section>
      <section class="panel job-binding-editor" data-binding-editor hidden aria-labelledby="bindingEditorTitle"><div class="panel-header"><h2 id="bindingEditorTitle" class="panel-title">迁移 / 更新绑定</h2></div><form data-binding-form class="job-section-body">
      <div data-binding-identity></div><p class="field-help">选择原节点可保留节点并应用当前有效期和策略；选择其他节点会迁移账号。请先停止该账号并关闭旧连接。</p>
      <div class="form-group"><label for="bindingTarget">目标节点</label><select id="bindingTarget" class="setting-input" required data-binding-target aria-describedby="bindingLoadState bindingError"></select></div>
      <p id="bindingLoadState" data-binding-state role="status"></p><div id="bindingError" class="job-error" data-binding-error role="alert"></div>
      <div class="job-actions"><button type="submit" class="btn btn-primary" data-binding-save>确认迁移 / 更新</button><button type="button" class="btn" data-binding-reload>刷新目标节点</button><button type="button" class="btn" data-binding-cancel>取消</button></div></form></section>`;
    mount.querySelector('[data-session-list]')!.before(mount.querySelector('[data-binding-editor]')!);
    mount.querySelector<HTMLFormElement>('[data-binding-form]')!.addEventListener('submit',e=>{e.preventDefault();void this.migrateBinding();});
    mount.addEventListener('click', e=>{void this.click(e);});
    mount.querySelector<HTMLFormElement>('[data-job-access-form]')!.addEventListener('submit',e=>{e.preventDefault();void this.acquire();});
    mount.addEventListener('change',e=>this.change(e));
    mount.querySelector('[data-access-session]')!.addEventListener('input',()=>this.clearAccess());
    mount.querySelector('[data-session-search]')!.addEventListener('input',()=>{window.clearTimeout(this.timer);this.timer=window.setTimeout(()=>{this.page=1;void this.loadSessions();},250);});
    mount.querySelector('[data-session-page]')!.addEventListener('keydown',e=>{if ((e as KeyboardEvent).key==='Enter'){e.preventDefault();this.jumpPage();}});
    document.addEventListener('proxyfleet:language',()=>{if(this.active){this.renderJobs();this.renderSessions();this.renderBindingIdentity();this.renderBindingNodes(this.value('[data-binding-target]'));this.accessControls();}});
    translateTree(mount);
  }
  setActive(active: boolean): void {
    this.active=active; this.generation++;
    this.stopStatusPolling();
    this.readAbort?.abort(); this.sessionAbort?.abort(); window.clearTimeout(this.timer); this.clearAccess();
    this.closeBinding(false);
    if(active) void this.reload();
    else { this.jobs=[]; this.configs=[]; this.mount.querySelector<HTMLElement>('[data-session-list]')!.innerHTML=''; }
  }
  private value(selector:string): string { return this.mount.querySelector<HTMLInputElement|HTMLSelectElement>(selector)!.value; }
  private error(selector:string, error:unknown): void {
    const raw=error instanceof Error?error.message:String(error||'');
    const messages:Record<string,string>={
      "all eligible nodes have reached this application's account limit":'该应用的可用节点已满额。请释放或迁移现有绑定，或添加节点；原绑定保持不变。',
      'no eligible nodes available for job: automatic failover cooldown; retry in 30 seconds':'故障转移冷却中，请在 30 秒后重试。',
      'job operation conflicts with current state: binding changed; reload before migrating':'绑定已被其他操作修改。请取消并刷新绑定列表后再迁移。',
      'no eligible nodes available for job':'当前没有合格的可用节点。请检查节点健康和应用 Profile；原绑定保持不变。',
    };
    this.mount.querySelector<HTMLElement>(selector)!.textContent=raw?localizedAPIMessage(tr(messages[raw]||raw),'任务操作失败'):'';
  }
  private async api<T>(path:string, options:RequestInit={}):Promise<T> {
    const response=await fetch(path,{cache:'no-store',...options});
    if(response.status===401) {this.clearAccess();document.getElementById('loginOverlay')?.classList.add('show');}
    try {return await readJSON<T>(response);}
    catch(error) {throw new JobAPIError(error instanceof Error?error.message:String(error),response.status);}
  }
  async reload():Promise<void> {
    if(this.binding&&!this.pending.has('migration'))this.closeBinding(false);
    this.stopStatusPolling();
    this.readAbort?.abort(); const abort=new AbortController();this.readAbort=abort;const generation=++this.generation;
    this.clearAccess();
    this.error('[data-runtime-error]','');
    setText(this.mount.querySelector<HTMLElement>('[data-jobs-updated]')!,'正在读取任务状态…');
    try {
      const [runtime,settings]=await Promise.all([this.api<{jobs:JobStatus[]}>('/api/jobs',{signal:abort.signal}),this.api<{jobs:JobConfig[],mode:string}>('/api/settings',{signal:abort.signal})]);
      if(!this.active||generation!==this.generation)return;
      const jobs=readJobStatuses(runtime);
      if(!['pool','hybrid','multi-port'].includes(settings.mode)||(settings.jobs!=null&&!Array.isArray(settings.jobs)))throw new Error(tr('服务器响应格式无效，请重试。'));
      this.jobs=jobs;this.configs=settings.jobs||[];this.renderJobs();
      for(const selector of ['[data-access-job]','[data-session-job]']) {
        const select=this.mount.querySelector<HTMLSelectElement>(selector)!; const old=select.value;
        select.innerHTML=(selector==='[data-session-job]'?'<option value="">全部应用</option>':'')+this.jobs.map(j=>`<option value="${esc(j.name)}" translate="no">${esc(j.name)}</option>`).join('');
        if([...select.options].some(o=>o.value===old))select.value=old;
      }
      translateTree(this.mount);
      this.accessControls();
      this.markUpdated();
      this.scheduleStatusPoll();
      await this.loadSessions();
    } catch(error) { if(!abort.signal.aborted&&generation===this.generation){this.error('[data-runtime-error]',error);setText(this.mount.querySelector<HTMLElement>('[data-jobs-updated]')!,'读取失败，请重试；已有内容可能过期。');} }
  }
  private markUpdated():void {
    const status=this.mount.querySelector<HTMLElement>('[data-jobs-updated]')!;
    status.innerHTML='<span>状态更新于</span> <time></time>';
    const time=status.querySelector('time')!;time.dateTime=new Date().toISOString();
    setDate(time,time.dateTime,true);
    translateTree(status);
  }
  private stopStatusPolling():void {
    window.clearTimeout(this.statusTimer);this.statusAbort?.abort();
    this.statusRetryDelay=2000;
  }
  private scheduleStatusPoll(delay=2000):void {
    window.clearTimeout(this.statusTimer);
    if(this.active&&this.jobs.some(j=>j.refreshing))this.statusTimer=window.setTimeout(()=>{void this.pollStatus();},delay);
  }
  private async pollStatus():Promise<void> {
    if(!this.active)return;
    const abort=new AbortController(),generation=this.generation;this.statusAbort=abort;
    try {
      const data=await this.api<{jobs:JobStatus[]}>('/api/jobs',{signal:abort.signal});
      if(abort.signal.aborted||!this.active||generation!==this.generation)return;
      const jobs=readJobStatuses(data);
      if(jobs.length!==this.jobs.length||jobs.some((job,i)=>job.name!==this.jobs[i].name||job.mode!==this.jobs[i].mode||job.selection!==this.jobs[i].selection)) {await this.reload();return;}
      this.jobs=jobs;this.renderJobs();
      this.statusRetryDelay=2000;this.error('[data-runtime-error]','');
      this.markUpdated();
      this.scheduleStatusPoll();
    } catch(error) {
      if(abort.signal.aborted||!this.active||generation!==this.generation)return;
      this.error('[data-runtime-error]',error);
      const retry=!(error instanceof JobAPIError)||(error.status>=200&&error.status<300)||error.status>=500||error.status===408||error.status===429;
      setText(this.mount.querySelector<HTMLElement>('[data-jobs-updated]')!,retry?'状态更新暂时失败，正在重试；已有内容可能过期。':'读取失败，请重试；已有内容可能过期。');
      if(retry){this.scheduleStatusPoll(this.statusRetryDelay);this.statusRetryDelay=Math.min(this.statusRetryDelay*2,30000);}
    }
  }
  private nodeName(node: string, name?: string): string {
    return (typeof name==='string' ? name.trim() : '') || this.jobs.flatMap(j=>j.selected).find(n=>n.node===node&&n.name?.trim())?.name?.trim() || '';
  }
  private nodeLabel(node: string, name?: string): string {
    const label=this.nodeName(node,name);
    return label ? `${label} (${shortNodeID(node)})` : node;
  }
  private renderNode(node: string, name?: string): string {
    const label=this.nodeName(node,name);
    return `<div class="job-node-identity"><strong ${label?'translate="no"':''}>${esc(label||tr('节点名称不可用'))}</strong><details class="job-node-id"><summary>${tr('节点 ID')}</summary><code class="tt-mono" translate="no">${esc(node)}</code><button type="button" class="btn btn-sm" data-copy-job-node="${esc(node)}">${tr('复制节点 ID')}</button></details></div>`;
  }
  private renderFailover(s:SessionInfo):string {
    const e=s.last_failover;if(!e)return '';
    const reason=({node_missing:'原节点已不在运行时',node_unavailable:'原节点不可用',dial_failed:'代理连接建立失败'} as Record<string,string>)[e.reason]||e.reason;
    return `<details class="job-failover-history"><summary>${esc(tr('自动迁移 {count} 次',{count:s.failover_count||1}))}</summary><div class="field-help">${esc(tr('最近一次'))} · ${esc(date(e.at))} · ${esc(tr(reason))}</div><div>${esc(tr('原节点'))}：${this.renderNode(e.from_node,e.from_name)}</div><div>${esc(tr('新节点'))}：${this.renderNode(e.to_node,e.to_name)}</div></details>`;
  }
  private renderBindingIdentity():void {
    if(this.binding)this.mount.querySelector<HTMLElement>('[data-binding-identity]')!.innerHTML=`<div class="tt-mono" translate="no">${esc(this.binding.job)} / ${esc(this.binding.session)}</div>${this.renderNode(this.binding.node,this.binding.node_name)}`;
  }
  private renderJobs():void {
    const focused=document.activeElement as HTMLElement|null;
    const focusedJob=focused?.closest<HTMLElement>('[data-status-job]')?.dataset.statusJob;
    const focusControl=focused?.matches('summary')?'summary':focused?.matches('[data-refresh-job]')?'[data-refresh-job]':'';
    const expanded=new Set([...this.mount.querySelectorAll<HTMLElement>('[data-status-job]')].filter(card=>card.querySelector('details')?.open).map(card=>card.dataset.statusJob));
    this.mount.querySelector<HTMLElement>('[data-job-status-list]')!.innerHTML=this.jobs.length?this.jobs.map(j=>{
      const cfg=this.configs.find(c=>c.name===j.name);
      return `<article class="panel job-status-card" data-status-job="${esc(j.name)}"><div class="panel-header"><h2 class="panel-title" translate="no">${esc(j.name)}</h2><div class="job-actions"><span data-mode="${esc(j.mode)}">${esc(modeLabel(j.mode))} · ${esc(selectionLabel(j.selection))}</span>${j.selection==='auto'?`<button type="button" class="btn btn-sm" data-refresh-job="${esc(j.name)}" ${j.refreshing||this.pending.has(`refresh:${j.name}`)?'disabled':''}>${j.refreshing?tr('测速中…'):tr('立即测速')}</button>`:''}</div></div>
        <div class="job-section-body"><p class="job-summary">${esc(tr('候选 {candidates} · 已测 {measured} · 可选 {selected}',{candidates:j.candidates,measured:j.measured,selected:j.selected.length}))}</p>${policySummary(cfg)}<p class="field-help">${tr('节点分组')}: <span translate="no">${esc(cfg?.profile||'—')}</span> · ${tr('代理入口')}: <span translate="no">${esc(!cfg?'—':ingressOf(cfg)==='shared'?tr('统一端口 · 应用密码'):cfg.endpoint||tr('独立节点端口'))}</span></p>
        ${j.selected.length?`<details ${expanded.has(j.name)?'open':''}><summary>${tr('查看选中节点')}</summary><ul class="job-node-list">${j.selected.map(n=>`<li><span class="tt-mono" translate="no">${esc(n.name||n.node)}</span>${n.duration_ms!==undefined?`<span>${n.duration_ms.toFixed(1)} ms · ${((n.success_rate||0)*100).toFixed(0)}%</span>`:''}</li>`).join('')}</ul></details>`:`<p class="job-empty">${tr(j.selection==='auto'?'暂无通过测速的可用节点，请检查目标或执行测速。':'Profile 内暂无可用节点，请检查匹配规则和健康状态。')}</p>`}</div></article>`;
    }).join(''):'<div class="panel job-empty">尚未配置应用。点击“配置应用”开始。</div>';
    translateTree(this.mount.querySelector('[data-job-status-list]')!);
    if(focusedJob&&focusControl)[...this.mount.querySelectorAll<HTMLElement>('[data-status-job]')].find(card=>card.dataset.statusJob===focusedJob)?.querySelector<HTMLElement>(focusControl)?.focus({preventScroll:true});
  }
  private clearAccess():void {
    this.accessRevision++;
    this.proxyURL='';this.mount.querySelector<HTMLInputElement>('#jobAccessURL')!.value='';
    this.mount.querySelector<HTMLInputElement>('#jobAccessURL')!.type='password';
    this.mount.querySelector<HTMLElement>('[data-access-output]')!.hidden=true;
    this.mount.querySelector<HTMLElement>('[data-access-result]')!.textContent='';this.error('[data-access-error]','');
    const reveal=this.mount.querySelector<HTMLButtonElement>('[data-reveal-job-url]')!;setText(reveal,'显示');reveal.setAttribute('aria-pressed','false');
  }
  private accessControls():void {
    const job=this.jobs.find(j=>j.name===this.value('[data-access-job]'));
    const cfg=this.configs.find(j=>j.name===job?.name);
    const input=this.mount.querySelector<HTMLInputElement>('[data-access-session]')!;input.disabled=job?.mode!=='pinned';input.required=job?.mode==='pinned';
    const button=this.mount.querySelector<HTMLButtonElement>('[data-acquire-job]')!;
    button.disabled=!job||this.accessBlocked();
    setText(button,job?.mode==='pooled'?'获取应用入口':'创建 / 查看账号绑定');
    this.mount.querySelector<HTMLElement>('[data-job-access-help]')!.textContent=cfg?.mode==='pinned'&&ingressOf(cfg)!=='direct'
      ? tr('可选操作：提前创建绑定或查看已有入口。不使用此助手也会在首次代理连接时自动绑定；点击创建会占用账号名额。') : bindingHelp(cfg);
  }
  private accessBlocked():boolean {return !!this.binding||this.pending.has('access')||this.pending.has('migration')||[...this.pending].some(key=>key.startsWith('release:'));}
  private async acquire():Promise<void> {
    if(this.accessBlocked())return;
    const name=this.value('[data-access-job]'),job=this.jobs.find(j=>j.name===name);if(!job)return;
    const session=job.mode==='pinned'?this.value('[data-access-session]').trim():'';
    const cfg=this.configs.find(c=>c.name===name);
    if(job.mode==='pinned'&&(!session||(ingressOf(cfg)!=='direct'&&!/^[A-Za-z0-9_-]{1,128}$/.test(session)))) {this.error('[data-access-error]',tr('账号 ID 需为 1–128 位字母、数字、下划线或连字符。'));return;}
    this.clearAccess();this.pending.add('access');this.accessControls();const generation=this.generation,accessRevision=this.accessRevision;
    try {
      this.accessOperation=this.api<Access>(`/api/jobs/${encodeURIComponent(name)}/acquire`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({session})});
      const result=await this.accessOperation;
      if(!this.active||generation!==this.generation||accessRevision!==this.accessRevision||name!==this.value('[data-access-job]')||(job.mode==='pinned'&&session!==this.value('[data-access-session]').trim()))return;
      this.mount.querySelector<HTMLElement>('[data-access-result]')!.innerHTML=`<div>${bindingStatus(result)}${result.session?` · ${tr('到期时间')}: ${esc(expiry(result))}`:''} · ${tr('请求并发数')}: ${esc(result.concurrency)} · ${tr('请求超时')}: ${esc(result.timeout)}</div>${result.node?this.renderNode(result.node,result.node_name):esc(name)}`;
      const canRetry = result.state==='paused' && result.failover_available===true && cfg?.failure_policy==='failover';
      if ((result.state==='ready' || canRetry) && result.proxy_url) {
        this.proxyURL=result.proxy_url;
        this.showURL();
        if (canRetry) {
          const note=document.createElement('p');
          setText(note,'下次新连接将尝试故障转移，成功后才会更新绑定。');
          this.mount.querySelector('[data-access-result]')!.append(note);
        }
      }
      else this.error('[data-access-error]',tr(this.configs.find(c=>c.name===name)?.failure_policy==='failover'?'暂时无法恢复绑定。请检查节点、容量或冷却状态；过期和配置变更仍需手动处理。':'此绑定不可用。节点恢复后可继续使用原绑定；如需手动迁移，请先停止客户端并关闭旧连接。'));
      await this.loadSessions();
    } catch(error){if(this.active&&generation===this.generation&&accessRevision===this.accessRevision&&name===this.value('[data-access-job]')&&(job.mode!=='pinned'||session===this.value('[data-access-session]').trim()))this.error('[data-access-error]',error);}
    finally {this.accessOperation=undefined;this.pending.delete('access');this.accessControls();}
  }
  private showURL():void {this.mount.querySelector<HTMLInputElement>('#jobAccessURL')!.value=this.proxyURL.replace(/^http:/,this.value('[data-access-protocol]')+':');this.mount.querySelector<HTMLElement>('[data-access-output]')!.hidden=!this.proxyURL;}
  private async loadSessions():Promise<void> {
    if(!this.active)return;this.sessionAbort?.abort();const abort=new AbortController();this.sessionAbort=abort;
    const query=new URLSearchParams({page:String(this.page),page_size:'20',job:this.value('[data-session-job]'),state:this.value('[data-session-state]'),q:this.value('[data-session-search]')});
    this.error('[data-session-error]','');
    try {
      const data=await this.api<SessionPage>('/api/jobs/sessions?'+query,{signal:abort.signal});if(abort.signal.aborted||!this.active)return;
      if(!Array.isArray(data.sessions)||data.sessions.some(s=>!s||typeof s.job!=='string'||typeof s.session!=='string'||typeof s.node!=='string'||(s.node_name!==undefined&&typeof s.node_name!=='string')||typeof s.state!=='string'||!validFailover(s))||
        !data.pagination||!Number.isInteger(data.pagination.page)||data.pagination.page<1||!Number.isInteger(data.pagination.total_items)||data.pagination.total_items<0||!Number.isInteger(data.pagination.total_pages)||data.pagination.total_pages<0)throw new Error(tr('服务器响应格式无效，请重试。'));
      this.page=data.pagination.page;this.pages=data.pagination.total_pages;this.sessions=data.sessions;
      this.sessionTotal=data.pagination.total_items;this.renderSessions();
    }catch(error){if(!abort.signal.aborted)this.error('[data-session-error]',error);}
  }
  private sessionRow(s: SessionInfo): string {
    const canMigrate = this.configs.some(j=>j.name===s.job && j.mode==='pinned');
    const cleanup = s.reclaim_at ? tr('预计回收：{time}',{time:date(s.reclaim_at)})
      : s.active_connections ? tr('连接使用中，暂停回收') : tr('未计划空闲回收');
    return `<tr data-state="${esc(s.state)}">
      <td class="binding-account"><strong translate="no">${esc(s.job)}</strong>
        <div class="tt-mono" translate="no">${esc(s.session)}</div></td>
      <td class="binding-node">${this.renderNode(s.node,s.node_name)}</td>
      <td class="binding-status">${bindingStatus(s)}
        <div class="field-help">${esc(expiry(s))}</div>${this.renderFailover(s)}</td>
      <td class="binding-usage"><span>${esc(tr('活跃连接：{count}',{count:s.active_connections??0}))}</span>
        <div class="field-help">${esc(tr('最近使用：{time}',{time:date(s.last_used_at||'')}))}</div>
        <div class="field-help">${esc(cleanup)}</div></td>
      <td class="binding-actions"><div class="job-actions">
        <button type="button" class="btn btn-sm" data-migrate-job="${esc(s.job)}" data-migrate-session="${esc(s.session)}" ${canMigrate?'':'disabled'}>迁移 / 更新绑定</button>
        <button type="button" class="btn btn-sm btn-danger" data-release-job="${esc(s.job)}" data-release-session="${esc(s.session)}">释放会话</button>
      </div></td></tr>`;
  }
  private renderSessions():void {
      const ready = this.sessions.filter(s=>s.state==='ready').length;
      const paused = this.sessions.filter(s=>s.state==='paused').length;
      const other = this.sessions.length - ready - paused;
      const summary = tr('本页 {count} 条',{count:this.sessions.length});
      this.mount.querySelector<HTMLElement>('[data-session-list]')!.innerHTML=this.sessions.length?`
        <div class="binding-totals"><strong>${esc(summary)}</strong>
          <span class="binding-state" data-state="ready">${esc(stateLabel('ready'))} ${ready}</span>
          <span class="binding-state" data-state="paused">${esc(stateLabel('paused'))} ${paused}</span>
          ${other ? `<span>${esc(tr('其他状态'))} ${other}</span>` : ''}
        </div>
        <div class="job-table-wrap"><table class="job-session-table" aria-labelledby="bindingListTitle">
          <thead><tr><th scope="col">应用 / 账号</th><th scope="col">节点</th>
          <th scope="col">状态 / 到期时间</th><th scope="col">连接 / 空闲回收</th><th scope="col">操作</th></tr></thead>
          <tbody>${this.sessions.map(s=>this.sessionRow(s)).join('')}</tbody>
        </table></div>`:'<p class="job-empty">没有匹配的会话。</p>';
      setText(this.mount.querySelector<HTMLElement>('[data-session-count]')!,'共 {count} 条 · {page} / {pages} 页',{count:this.sessionTotal,page:this.page,pages:Math.max(1,this.pages)});
    const input=this.mount.querySelector<HTMLInputElement>('[data-session-page]')!;
    input.value=String(this.page);
    input.dataset.max=String(Math.max(1,this.pages));
    validateNumericField(input);
      this.mount.querySelector<HTMLButtonElement>('[data-session-prev]')!.disabled=this.page<=1;
      this.mount.querySelector<HTMLButtonElement>('[data-session-next]')!.disabled=this.page>=this.pages;
      translateTree(this.mount.querySelector('[data-session-list]')!);this.bindingControls();
  }
  private change(event:Event):void {
    const target=event.target as Element;
    if(target.matches('[data-access-job]')){this.clearAccess();this.accessControls();}
    if(target.matches('[data-access-protocol]'))this.showURL();
    if(target.matches('[data-session-job],[data-session-state]')){this.page=1;void this.loadSessions();}
  }
  private jumpPage():void {
    const input=this.mount.querySelector<HTMLInputElement>('[data-session-page]')!;
    input.required=true;
    validateNumericField(input);
    if (!input.reportValidity()) return;
    this.page=Number(input.value);
    void this.loadSessions();
  }
  private bindingControls():void {
    const busy=this.pending.has('migration');
    for(const button of this.mount.querySelectorAll<HTMLButtonElement>('[data-migrate-job],[data-release-job]')) {
      button.disabled=!!this.binding||busy||[...this.pending].some(k=>k.startsWith('release:'))||
        (button.hasAttribute('data-migrate-job')&&(this.pending.has('access')||!this.configs.some(j=>j.name===button.dataset.migrateJob&&j.mode==='pinned')));
    }
    this.mount.querySelector<HTMLButtonElement>('[data-binding-save]')!.disabled=busy||!this.bindingNodes.some(n=>n.available||n.node===this.binding?.node);
    this.mount.querySelector<HTMLSelectElement>('[data-binding-target]')!.disabled=busy||!this.bindingNodes.length;
    this.mount.querySelector<HTMLButtonElement>('[data-binding-reload]')!.disabled=busy;
    this.mount.querySelector<HTMLButtonElement>('[data-binding-cancel]')!.disabled=busy;
    this.accessControls();
  }
  private closeBinding(restoreFocus=true):void {
    this.bindingAbort?.abort();this.binding=undefined;this.bindingNodes=[];
    this.mount.querySelector<HTMLElement>('[data-binding-editor]')!.hidden=true;
    this.bindingControls();
    if(restoreFocus) {
      if(this.bindingOpener?.isConnected)this.bindingOpener.focus();
      else this.mount.querySelector<HTMLButtonElement>('[data-reload-sessions]')?.focus();
    }
    this.bindingOpener=undefined;
  }
  private async openBinding(binding:SessionInfo, opener:HTMLButtonElement):Promise<void> {
    this.binding={...binding};this.bindingOpener=opener;this.clearAccess();
    const panel=this.mount.querySelector<HTMLElement>('[data-binding-editor]')!;panel.hidden=false;
    this.renderBindingIdentity();
    panel.scrollIntoView({block:'nearest'});
    await this.loadBindingNodes();
    if(this.active&&this.binding?.revision===binding.revision)this.mount.querySelector<HTMLSelectElement>('[data-binding-target]')!.focus();
  }
  private async loadBindingNodes():Promise<void> {
    const binding=this.binding;if(!binding||this.pending.has('migration'))return;
    this.bindingAbort?.abort();const abort=new AbortController();this.bindingAbort=abort;
    this.bindingNodes=[];this.bindingControls();this.error('[data-binding-error]','');
    const select=this.mount.querySelector<HTMLSelectElement>('[data-binding-target]')!;select.innerHTML='';
    setText(this.mount.querySelector<HTMLElement>('[data-binding-state]')!,'正在读取节点名额…');
    try {
      const data=await this.api<{nodes:NodeCapacity[]}>(`/api/jobs/${encodeURIComponent(binding.job)}/nodes`,{signal:abort.signal});
      if(abort.signal.aborted||!this.active||this.binding!==binding)return;
      if(!Array.isArray(data.nodes)||data.nodes.some(n=>typeof n.node!=='string'||(n.name!==undefined&&typeof n.name!=='string')||!Number.isInteger(n.accounts)||!Number.isInteger(n.limit)||typeof n.available!=='boolean'))throw new Error(tr('服务器响应格式无效，请重试。'));
      this.bindingNodes=data.nodes;
      const current=data.nodes.find(n=>n.node===binding.node);if(current?.name)binding.node_name=current.name;
      this.renderBindingIdentity();
      const target=data.nodes.find(n=>n.node===binding.node)||data.nodes.find(n=>n.available);
      this.renderBindingNodes(target?.node||'');
      setText(this.mount.querySelector<HTMLElement>('[data-binding-state]')!,target?'名额按当前应用计算；保存时会再次校验。':'没有可用名额或合格节点。原绑定保持不变。');
    } catch(error) {if(!abort.signal.aborted&&this.active&&this.binding===binding){this.error('[data-binding-error]',error);this.mount.querySelector<HTMLElement>('[data-binding-state]')!.textContent='';}}
    finally {if(!abort.signal.aborted)this.bindingControls();}
  }
  private renderBindingNodes(selected: string):void {
    if(!this.binding)return;
    const select=this.mount.querySelector<HTMLSelectElement>('[data-binding-target]')!;
    select.innerHTML=this.bindingNodes.map(n=>`<option translate="no" value="${esc(n.node)}" ${!n.available&&n.node!==this.binding!.node?'disabled':''}>${esc(this.nodeLabel(n.node,n.name))} · ${n.accounts} / ${n.limit||'∞'}${n.node===this.binding!.node?' · '+esc(tr('当前节点')):''}</option>`).join('');
    select.value=selected;
  }
  private async migrateBinding():Promise<void> {
    const binding=this.binding,node=this.value('[data-binding-target]');
    if(!binding||!node||this.pending.has('migration')||!this.bindingNodes.some(n=>n.node===node&&(n.available||n.node===binding.node)))return;
    if(!binding.revision){this.error('[data-binding-error]',tr('绑定已被其他操作修改。请取消并刷新绑定列表后再迁移。'));return;}
    this.pending.add('migration');this.bindingControls();this.error('[data-binding-error]','');
    try {
      const confirmed=await window.requestConfirmation?.(tr('迁移 / 更新绑定'),tr('将 {app} / {account} 从 {from} 更新到 {to}，并应用当前绑定有效期。请确认已停止该账号并关闭旧连接。',{app:binding.job,account:binding.session,from:this.nodeLabel(binding.node,binding.node_name),to:this.nodeLabel(node,this.bindingNodes.find(n=>n.node===node)?.name)}),tr('确认迁移 / 更新'));
      if(!confirmed||!this.active||this.binding!==binding)return;
      const access=await this.api<Access>(`/api/jobs/${encodeURIComponent(binding.job)}/migrate`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({session:binding.session,node,expected_revision:binding.revision})});
      if(!this.active||this.binding!==binding)return;
      if(access.job!==binding.job||access.session!==binding.session||access.node!==node||!access.revision)throw new Error(tr('迁移结果无法确认，请取消并刷新绑定列表，不要直接重试。'));
      this.clearAccess();this.closeBinding(false);await this.loadSessions();
      window.showToast?.(tr('绑定已更新'));
    } catch(error) {if(this.active&&this.binding===binding)this.error('[data-binding-error]',error);}
    finally {
      this.pending.delete('migration');this.bindingControls();
      if(this.active&&!this.binding) {
        const opener=[...this.mount.querySelectorAll<HTMLButtonElement>('[data-migrate-job]')].find(b=>b.dataset.migrateJob===binding.job&&b.dataset.migrateSession===binding.session);
        (opener||this.mount.querySelector<HTMLButtonElement>('[data-reload-sessions]'))?.focus();
      }
    }
  }
  private async click(event:Event):Promise<void> {
    const target=event.target as Element;
    if (target.closest('[data-jump-bindings]')) {
      const heading=this.mount.querySelector<HTMLElement>('#bindingListTitle')!;
      heading.focus({preventScroll:true});
      heading.scrollIntoView({block:'start',behavior:scrollBehavior()});
    }
    if(target.closest('[data-configure-jobs]')){await window.switchTab?.('settings');document.getElementById('jobSettingsMount')?.scrollIntoView({block:'start'});document.querySelector<HTMLButtonElement>('[data-add-job]')?.focus();}
    if(target.closest('[data-reload-jobs]'))void this.reload();
    if(target.closest('[data-reload-sessions]'))void this.loadSessions();
    if(target.closest('[data-session-prev]')&&this.page>1){this.page--;void this.loadSessions();}
    if(target.closest('[data-session-next]')&&this.page<this.pages){this.page++;void this.loadSessions();}
    if(target.closest('[data-session-go]'))this.jumpPage();
    if(target.closest('[data-binding-cancel]'))this.closeBinding();
    if(target.closest('[data-binding-reload]'))void this.loadBindingNodes();
    const copyNode=target.closest<HTMLButtonElement>('[data-copy-job-node]');
    if(copyNode){try{await copyText(copyNode.dataset.copyJobNode!);window.showToast?.(tr('已复制'));}catch(error){window.showToast?.(tr('复制失败，请手动复制节点 ID'));}}
    const migrate=target.closest<HTMLButtonElement>('[data-migrate-job]');
    if(migrate&&!this.accessBlocked()){const binding=this.sessions.find(s=>s.job===migrate.dataset.migrateJob&&s.session===migrate.dataset.migrateSession);if(binding)void this.openBinding(binding,migrate);}
    if(target.closest('[data-copy-job-url]')){try{await copyText(this.value('#jobAccessURL'));window.showToast?.(tr('已复制'));}catch(error){this.error('[data-access-error]',error);}}
    if(target.closest('[data-reveal-job-url]')){const input=this.mount.querySelector<HTMLInputElement>('#jobAccessURL')!;const visible=input.type==='password';input.type=visible?'text':'password';const btn=this.mount.querySelector<HTMLButtonElement>('[data-reveal-job-url]')!;setText(btn,visible?'隐藏':'显示');btn.setAttribute('aria-pressed',String(visible));}
    const refresh=target.closest<HTMLButtonElement>('[data-refresh-job]');
    if(refresh){const name=refresh.dataset.refreshJob!,key=`refresh:${name}`;if(this.pending.has(key))return;this.pending.add(key);refresh.disabled=true;try{await this.api(`/api/jobs/${encodeURIComponent(name)}/refresh`,{method:'POST'});if(this.active)await this.reload();}catch(error){this.error('[data-runtime-error]',error);}finally{this.pending.delete(key);if(this.active)this.renderJobs();}}
    const release=target.closest<HTMLButtonElement>('[data-release-job]');
    if(release){if(this.binding||this.pending.has('migration'))return;const job=release.dataset.releaseJob!,session=release.dataset.releaseSession!,key=`release:${job}:${session}`;if(this.pending.has(key))return;this.pending.add(key);release.disabled=true;this.accessControls();
      try{const confirmed=await window.requestConfirmation?.(tr('释放会话'),tr('释放 {session} 后，同一 ID 再次连接可能分配到其他节点。请先停止客户端并关闭旧连接。',{session}),tr('释放'));if(!confirmed)return;
        this.clearAccess();await this.accessOperation;
        await this.api(`/api/jobs/${encodeURIComponent(job)}/release`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({session})});this.clearAccess();if(this.active)await this.loadSessions();
      }catch(error){this.error('[data-session-error]',error);}finally{this.pending.delete(key);release.disabled=false;this.bindingControls();}
    }
  }
}

export function installJobsModule(editor:HTMLElement|null,runtime:HTMLElement|null):void {
  window.proxyFleetI18n?.registerMessages?.(jobMessages);
  if(editor)window.proxyFleetJobs=new JobsEditor(editor);
  if(runtime)window.proxyFleetJobRuntime=new JobsRuntime(runtime);
}
