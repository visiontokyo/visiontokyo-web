/*! VISION TOKYO journal-measurement v1 */
(function(w,d){
if(w.__VTJM)return;w.__VTJM=1;
function now(){return Date.now()}
function G(e,n){return e&&e.getAttribute(n)||''}
function O(t,e,f,o){t.addEventListener(e,f,o)}
function Q(k){try{return new URLSearchParams(L.search).get(k)||''}catch(e){return''}}
var L=location,N=navigator,de=d.documentElement,sc=d.currentScript||d.querySelector('script[src*="journal-measurement"]'),V='[data-view-id]:not([data-jtrack-id])',DQ=Q('measurement_test')=='1'||Q('journal_debug')=='1',S={},ac='',la='',tm,mx=0,pv=0,ps=now(),ex=d.hidden,io,
slug=G(d.querySelector('[data-journal-slug]'),'data-journal-slug')||G(sc,'data-slug')||(L.pathname.match(/\/journal\/([^\/]+)/)||[])[1]||'',
ver=G(d.querySelector('[data-journal-version]'),'data-journal-version')||G(sc,'data-page-version'),
va=G(sc,'data-variant').toUpperCase(),pid=Math.random().toString(36).slice(2)+now().toString(36),
ep=G(sc,'data-endpoint'),C=w.VT_CONFIG,ve=w.VISION_JOURNAL_ENDPOINT,on=!(N.globalPrivacyControl||N.doNotTrack=='1'||w.doNotTrack=='1');
if(va!='A'&&va!='B')va='';
if(!ep){if(C&&C.trackingEnabled===!1)on=!1;try{if(typeof ve=='string'&&new URL(ve,L.href).origin==L.origin)ep=ve}catch(e){}ep=ep||'/api/journal-event'}
function ok(){return w.VISION_JOURNAL_ENABLED===!0&&w.__JOURNAL_DEBUG__!==!0&&!DQ}
function E(ev,v,x){var o={event:ev,article_slug:slug,page_load_id:pid,page_version:ver,variant:va,view_id:v||'',occurred_at:now()},k,b;for(k in x)o[k]=x[k];
if(w.__JOURNAL_DEBUG__===!0||DQ){for(k in{__JOURNAL_EVENTS__:1,__VT_JOURNAL_EVENTS__:1})(w[k]=w[k]||[]).push(o);console.log('[journal]',o);return}
if(!on||!ok())return;b=JSON.stringify({events:[o]});try{if(N.sendBeacon(ep,b))return}catch(e){}if(ok())try{fetch(ep,{method:'POST',body:b,keepalive:!0,credentials:'omit'})['catch'](function(){})}catch(e){}}
function U(k){var v=Q('utm_'+k);return/^[\w.-]{1,100}$/.test(v)&&!/\d{10}/.test(v)?v:''}
function R(){var r=d.referrer,h;if(!r)return'direct_unknown';try{h=new URL(r).hostname}catch(e){return'other'}return h==L.hostname?'internal':/chatgpt|openai|perplexity|claude\.ai|gemini|copilot/.test(h)?'ai_referral':/(^|\.)(google|bing|yahoo|duckduckgo|naver)\./.test(h)?'organic_search':'other'}
function sp(){var h=de.scrollHeight,i=w.innerHeight,y=w.pageYOffset,p=h?Math.min(100,Math.round((y+i)/h*100)):0;if(p>mx)mx=p;return y>0&&y+i>=h-2}
function off(){if(!ac)return;var s=S[ac],t=now()-s.s;s.t+=t;clearTimeout(tm);E('view_exit',ac,{dwell_ms:t});ac=''}
function go(el){var id=G(el,'data-view-id'),s;if(id==ac)return;off();if(!id)return;s=S[id]||(S[id]={t:0});ac=la=id;s.s=now();if(!s.e){s.e=1;E('view_enter',id)}(function c(){var t;if(ac!=id||s.f)return;t=s.t+now()-s.s;if(t<3e3)tm=setTimeout(c,3e3-t);else{s.f=1;E('view_3s',id,{dwell_ms:t})}})()}
function rc(){var b=sp(),a,c,m=1/0,i,r,k,y=w.innerHeight/2;if(ex||d.hidden||!io)return;a=d.querySelectorAll(V);if(b)c=a[a.length-1];else for(i=0;i<a.length;i++)if(a[i].__ji){r=a[i].getBoundingClientRect();k=r.top>y?r.top-y:r.bottom<y?y-r.bottom:0;if(k<m){m=k;c=a[i]}}go(c)}
function scan(){var a=d.querySelectorAll(V),i;for(i=0;i<a.length;i++)if(!a[i].__jo){a[i].__jo=1;io.observe(a[i])}}
function init(){var q;if(w.IntersectionObserver){io=new IntersectionObserver(function(es){for(var i=0;i<es.length;i++)es[i].target.__ji=es[i].isIntersecting;rc()},{rootMargin:'-48% 0px -48% 0px',threshold:0});scan();w.MutationObserver&&new MutationObserver(scan).observe(de,{childList:!0,subtree:!0})}
function f(){if(!q){q=1;setTimeout(function(){q=0;rc()},100)}}O(w,'scroll',f,{passive:!0});O(w,'resize',f);rc()}
function hide(){if(ex)return;ex=1;off();sp();pv+=now()-ps;E('page_exit',la,{dwell_ms:pv,max_scroll_pct:mx,last_active_view_id:la})}
function show(){if(!ex||d.hidden)return;ex=0;ps=now();rc()}
O(d,'visibilitychange',function(){d.hidden?hide():show()});O(w,'pagehide',hide);O(w,'pageshow',function(e){e.persisted&&show()});
O(d,'click',function(e){var t=e.target,id,h,y;t=t.closest&&t.closest('[data-jtrack-id]');id=G(t,'data-jtrack-id');if(!id)return;h=t.href;h=(typeof h=='string'?h:G(t,'href')).split(/[?#]/)[0].slice(0,300);
y=(G(t,'data-cta-type')||G(t,'data-jtrack-type')).toLowerCase().replace(/_click$/,'');if(!/^(hpb|line|related|text_link)$/.test(y))y=/hotpepper\.jp/.test(h)?'hpb':/line\.me|lin\.ee/.test(h)?'line':h.indexOf(L.origin)?'text_link':'related';
E('cta_click',G(t.closest('[data-view-id]'),'data-view-id')||ac,{track_id:id.slice(0,100),cta_type:y=='text_link'?y:y+'_click',href:h})},!0);
var us=U('source'),rf=R(),vw=w.innerWidth;E('article_view','',{utm_source:us,utm_medium:U('medium'),utm_campaign:U('campaign'),utm_content:U('content'),utm_term:U('term'),referrer:rf,source_channel:us||rf,viewport:vw<768?'mobile':vw<1024?'tablet':'desktop'});
d.readyState=='loading'?O(d,'DOMContentLoaded',init):init()})(window,document);
