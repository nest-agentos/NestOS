const __vite__mapDeps=(i,m=__vite__mapDeps,d=(m.f||(m.f=["./mermaid.core-dbIaHPhQ.js","./index-CfmEd6c7.js","./index-B84L4PRp.css","./mdx-renderer-CiKtGp8Y.js"])))=>i.map(i=>d[i]);
import{a6 as u,v as E,ac as b,ab as y}from"./mdx-renderer-CiKtGp8Y.js";import{_ as L}from"./index-CfmEd6c7.js";function S(){const s=new Uint8Array(16);if(typeof globalThis.crypto?.getRandomValues=="function")globalThis.crypto.getRandomValues(s);else for(let t=0;t<s.length;t++)s[t]=Math.floor(Math.random()*256);s[6]=s[6]&15|64,s[8]=s[8]&63|128;const e=Array.from(s,t=>t.toString(16).padStart(2,"0")).join("");return`${e.slice(0,8)}-${e.slice(8,12)}-${e.slice(12,16)}-${e.slice(16,20)}-${e.slice(20)}`}const T="mdx:reveal-content";function R(s,e){if(!(s===e||!e.contains(s))){for(let t=s.parentElement;t&&t!==e;t=t.parentElement)t instanceof HTMLDetailsElement&&(t.open=!0);s.dispatchEvent(new CustomEvent(T,{bubbles:!0}))}}function A(s){return["small","normal","large"].map((e,t)=>`<button type="button" data-size="${e}" style="flex:1;padding:12px 20px;border:2px solid #d0d5dd;border-radius:8px;background:#fff;cursor:pointer;font-size:14px;">
            <div style="font-weight:600;margin-bottom:4px;">${u("print."+e,s)}</div>
            <div style="color:#656d76;font-size:12px;">${12+t*2}px</div>
        </button>`).join("")}function C(s,e){const t=document.createElement("div");return t.style.cssText="position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,0.4);",t.innerHTML=`<div role="dialog" aria-modal="true" aria-label="${u("print.options",e)}" style="background:#fff;border-radius:12px;padding:24px;min-width:320px;box-shadow:0 8px 32px rgba(0,0,0,0.2);">
        <div style="font-size:16px;font-weight:600;margin-bottom:16px;">${u("print.options",e)}</div>
        <label style="display:flex;align-items:center;gap:8px;margin-bottom:16px;font-size:14px;">
            <input type="checkbox" data-show-file-name ${s?"checked":""}>${u("print.showFileName",e)}
        </label>
        <div style="font-size:14px;margin-bottom:8px;">${u("print.fontSize",e)}</div>
        <div style="display:flex;gap:12px;margin-bottom:16px;">${A(e)}</div>
        <div style="display:flex;justify-content:flex-end;gap:8px;">
            <button type="button" id="mdx-print-cancel" style="padding:8px 16px;border:1px solid #d0d5dd;border-radius:6px;background:#fff;cursor:pointer;font-size:13px;">${u("print.cancel",e)}</button>
        </div>
    </div>`,t}function z(s,e){return new Promise(t=>{const r=C(s,e),n=d=>{const l=r.querySelector("[data-show-file-name]").checked;r.remove(),document.removeEventListener("keydown",a),t(d?{fontSize:d,showFileName:l}:null)},a=d=>{d.key==="Escape"&&n()};r.addEventListener("click",d=>{const l=d.target.closest("[data-size],#mdx-print-cancel");l?n(l.dataset.size):d.target===r&&n()}),document.addEventListener("keydown",a),document.body.append(r),r.querySelector("[data-show-file-name]").focus()})}const $=`
/* ============================================
   ROOT & TYPOGRAPHY
   ============================================ */

.mdx-print {
    font-family: 
        -apple-system, 
        BlinkMacSystemFont, 
        "Segoe UI", 
        Roboto, 
        "Helvetica Neue", 
        Arial, 
        /* ✅ 添加中文字体支持 */
        "PingFang SC",           /* macOS 中文 */
        "Hiragino Sans GB",      /* macOS 中文备选 */
        "Microsoft YaHei",       /* Windows 中文 */
        "WenQuanYi Micro Hei",   /* Linux 中文 */
        "Noto Sans SC",          /* Google 中文字体 */
        sans-serif,
        "Apple Color Emoji", 
        "Segoe UI Emoji", 
        "Segoe UI Symbol";
    font-size: 14px;
    line-height: 1.8;  /* ✅ 中文适当增加行高 */
    color: #24292f;
    background: #ffffff;
    max-width: 800px;
    margin: 0 auto;
    padding: 40px 20px;
    
    /* ✅ 确保文本渲染正常 */
    -webkit-font-smoothing: antialiased;
    -moz-osx-font-smoothing: grayscale;
    text-rendering: optimizeLegibility;
}

.mdx-print * {
    box-sizing: border-box;
}

/* ============================================
   HEADER
   ============================================ */

.mdx-print-header {
    /* Title-only header: no divider line, whitespace separates it from the body. */
    margin-bottom: 32px;
}

.mdx-print-header__title {
    margin: 0;
    font-size: 1.75em;
    font-weight: 600;
    color: #24292f;
}

.mdx-print-header__meta {
    margin: 8px 0 0;
    font-size: 0.875em;
    color: #656d76;
}

.mdx-print-header__meta-item {
    display: inline;
}

.mdx-print-header__meta-item:not(:last-child)::after {
    content: " · ";
    color: #d0d7de;
}

/* ============================================
   HEADINGS
   ============================================ */

.mdx-print h1,
.mdx-print h2,
.mdx-print h3,
.mdx-print h4,
.mdx-print h5,
.mdx-print h6 {
    margin-top: 24px;
    margin-bottom: 16px;
    font-weight: 600;
    line-height: 1.25;
}

.mdx-print h1 {
    font-size: 2em;
    padding-bottom: 0.3em;
    border-bottom: 1px solid #d8dee4;
}

.mdx-print h2 {
    font-size: 1.5em;
    padding-bottom: 0.3em;
    border-bottom: 1px solid #d8dee4;
}

.mdx-print h3 { font-size: 1.25em; }
.mdx-print h4 { font-size: 1em; }
.mdx-print h5 { font-size: 0.875em; }
.mdx-print h6 { font-size: 0.85em; color: #656d76; }

/* ============================================
   PARAGRAPHS & INLINE ELEMENTS
   ============================================ */

.mdx-print p { margin: 0 0 16px; }
.mdx-print strong { font-weight: 600; }
.mdx-print em { font-style: italic; }

.mdx-print a {
    color: #0969da;
    text-decoration: none;
}

.mdx-print mark {
    background-color: #fff8c5;
    padding: 0.1em 0.2em;
    border-radius: 2px;
}

.mdx-print del {
    text-decoration: line-through;
    color: #656d76;
}

/* ============================================
   LISTS
   ============================================ */

.mdx-print ul,
.mdx-print ol {
    margin: 0 0 16px;
    padding-left: 2em;
    list-style-position: outside;
}

.mdx-print ul { list-style-type: disc; }
.mdx-print ol { list-style-type: decimal; }
.mdx-print ul ul { list-style-type: circle; }
.mdx-print ul ul ul { list-style-type: square; }
.mdx-print ol ol { list-style-type: lower-alpha; }
.mdx-print ol ol ol { list-style-type: lower-roman; }
.mdx-print li { display: list-item; margin: 0.25em 0; }
.mdx-print li > p { margin: 0; }
.mdx-print li.task-list-item { list-style: none; }
.mdx-print input[type="checkbox"] { margin-right: 0.5em; }

/* ============================================
   CODE
   ============================================ */

.mdx-print code {
    font-family: "SFMono-Regular", Consolas, "Liberation Mono", Menlo, monospace;
    font-size: 0.875em;
    background-color: rgba(175, 184, 193, 0.2);
    border-radius: 6px;
    padding: 0.2em 0.4em;
}

.mdx-print pre {
    margin: 0 0 16px;
    padding: 16px;
    overflow-x: auto;
    font-size: 0.875em;
    line-height: 1.45;
    background-color: #f6f8fa;
    border: 1px solid #d0d7de;
    border-radius: 6px;
}

.mdx-print pre code {
    background: transparent;
    padding: 0;
    border-radius: 0;
    font-size: inherit;
}

/* ============================================
   TABLE
   ============================================ */

.mdx-print table {
    border-collapse: collapse;
    width: 100%;
    margin: 0 0 16px;
}

.mdx-print th,
.mdx-print td {
    padding: 6px 13px;
    border: 1px solid #d0d7de;
    text-align: left;
}

.mdx-print th {
    font-weight: 600;
    background-color: #f6f8fa;
}

.mdx-print tr:nth-child(2n) {
    background-color: #f6f8fa;
}

/* ============================================
   BLOCKQUOTE
   ============================================ */

.mdx-print blockquote {
    margin: 0 0 16px;
    padding: 0 1em;
    color: #656d76;
    border-left: 0.25em solid #d0d7de;
}

/* ============================================
   HORIZONTAL RULE
   ============================================ */

.mdx-print hr {
    height: 0.25em;
    padding: 0;
    margin: 24px 0;
    background-color: #d0d7de;
    border: 0;
}

/* ============================================
   IMAGES
   ============================================ */

.mdx-print img {
    max-width: 100%;
    height: auto;
    display: block;
    margin: 16px 0;
}

/* ============================================
   CALLOUT / ADMONITION
   ============================================ */

.mdx-print-callout {
    margin: 16px 0;
    padding: 16px;
    border-radius: 6px;
    border-left: 4px solid;
}

.mdx-print-callout--note {
    border-left-color: #0969da;
    background-color: #ddf4ff;
}

.mdx-print-callout--warning {
    border-left-color: #9a6700;
    background-color: #fff8c5;
}

.mdx-print-callout--danger {
    border-left-color: #cf222e;
    background-color: #ffebe9;
}

.mdx-print-callout--tip {
    border-left-color: #1a7f37;
    background-color: #dafbe1;
}

/* ============================================
   PRINT-SPECIFIC STYLES
   ============================================ */

@media print {
    .mdx-print {
        max-width: none;
        padding: 0;
        font-size: 12pt;
    }

    .mdx-print,
    .mdx-print * {
        -webkit-print-color-adjust: exact !important;
        print-color-adjust: exact !important;
    }

    .mdx-print a {
        color: inherit;
        text-decoration: underline;
    }

    .mdx-print a[href]::after {
        content: none !important;
    }

    .mdx-print h1,
    .mdx-print h2,
    .mdx-print h3 {
        page-break-after: avoid;
        break-after: avoid;
    }

    .mdx-print pre,
    .mdx-print blockquote,
    .mdx-print img {
        page-break-inside: avoid;
        break-inside: avoid;
    }

    /* 表格容器：打印时取消横向滚动，允许正常分页 */
    .mdx-print .mdx-table-container {
        overflow: visible !important;
    }

    /* 长表格允许断页，但单行不在中间被切断 */
    .mdx-print table {
        break-inside: auto;
        page-break-inside: auto;
    }

    .mdx-print tr {
        break-inside: avoid;
        page-break-inside: avoid;
    }

    /* 跨页时表头重复 */
    .mdx-print thead {
        display: table-header-group;
    }

    .mdx-print p,
    .mdx-print li {
        orphans: 3;
        widows: 3;
    }

    /* === 打印时展开所有折叠内容 === */

    /* foldable 块：强制展开 <details> */
    .mdx-print details:not([open]) > :not(summary) {
        display: revert !important;
    }

    /* 代码块：移除折叠高度限制 */
    .mdx-print .mdx-code-block-wrapper--collapsed pre {
        max-height: none !important;
        overflow-y: visible !important;
    }

    /* 代码块：隐藏底部展开触发器 */
    .mdx-print .mdx-code-block-expand-trigger {
        display: none !important;
    }

    /* cloze 卡片：强制显示内容 */
    .mdx-print .mdx-cloze.hidden .mdx-cloze__content {
        display: inline !important;
    }

    /* cloze 卡片：隐藏占位符 */
    .mdx-print .mdx-cloze.hidden .mdx-cloze__placeholder {
        display: none !important;
    }

    /* cloze 卡片：隐藏 NEW、冷却和危险等仅用于交互的状态标记 */
    .mdx-print .mdx-cloze::before,
    .mdx-print .mdx-cloze::after {
        content: none !important;
        display: none !important;
    }

    /* cloze 卡片：停用打印时的脉冲动画 */
    .mdx-print .mdx-cloze.is-due,
    .mdx-print .mdx-cloze.is-danger {
        animation: none !important;
    }

}

@page {
    margin: 20mm 15mm;
    size: A4;
}

/* ============================================
   UTILITY CLASSES
   ============================================ */

.mdx-print--compact {
    font-size: 12px;
    line-height: 1.5;
}

.mdx-print--no-header .mdx-print-header {
    display: none;
}

.mdx-print-content { min-width: 0; overflow-wrap: anywhere; }`;let N=class{constructor(e={}){this.rendererOptions=e}renderer=null;getRenderer(){return this.renderer||(this.renderer=new E({...this.rendererOptions})),this.renderer}getStyles(e){let t=$;if(e.pageSize&&e.pageSize!=="A4"&&(t+=`
@page { size: ${e.pageSize}; }`),e.fontSize){const n={small:"12px",normal:"14px",large:"16px"}[e.fontSize]||"14px";t+=`
.mdx-print { font-size: ${n}; }`}if(e.styles){const r=Array.isArray(e.styles)?e.styles.join(`
`):e.styles;t+=`
/* Custom Styles */
`+r}return t}async resolvePrintOptions(e){if(e.fontSize)return e;const t=await z(e.showFileName!==!1,e.locale);return t?{...e,...t}:null}buildHeader(e){if(!e.showHeader)return"";const t=this.printTitle(e),r=e.headerMeta||{};let n="";return r.author&&(n+=`<span class="mdx-print-header__meta-item">${this.escapeHtml(r.author)}</span>`),r.date&&(n+=`<span class="mdx-print-header__meta-item">${this.escapeHtml(r.date)}</span>`),r.version&&(n+=`<span class="mdx-print-header__meta-item">v${this.escapeHtml(r.version)}</span>`),e.showFileName===!1&&!n?"":`
            <header class="mdx-print-header">
                ${e.showFileName===!1?"":`<h1 class="mdx-print-header__title">${this.escapeHtml(t)}</h1>`}
                ${n?`<div class="mdx-print-header__meta">${n}</div>`:""}
            </header>
        `}async renderForPrint(e,t={}){const r=this.getRenderer(),n=document.createElement("div");n.style.cssText="position:absolute;left:-9999px;visibility:hidden;",document.body.appendChild(n);try{await r.render(n,e);let a=n.innerHTML;return t.beforePrint&&(a=t.beforePrint(a)),a}finally{document.body.removeChild(n)}}async print(e,t={}){const r=await this.resolvePrintOptions(t);if(!r)return;const n=await this.renderForPrint(e,r);await this.printFromHtml(n,r)}async printFromHtml(e,t={}){const r=await this.resolvePrintOptions(t);if(!r)return;const n=this.getStyles(r),a=this.buildHeader(r),d=r.variant==="compact"?"mdx-print--compact":"",l=a.trim()?"":"mdx-print--no-header",o="mdx-print-overlay";let i=document.getElementById(o);i||(i=document.createElement("div"),i.id=o,document.body.appendChild(i));const c="mdx-print-overlay-style";let m=document.getElementById(c);m||(m=document.createElement("style"),m.id=c,document.head.appendChild(m)),m.textContent=`
            #${o} { display: none; }
            @media print {
                html, body {
                    overflow: visible !important;
                    height: auto !important;
                    position: static !important;
                }
                body > *:not(#${o}) { display: none !important; }
                #${o} {
                    display: block !important;
                    position: static !important;
                    width: auto !important;
                    overflow: visible !important;
                    height: auto !important;
                }
            }
            ${n}
        `,e=this.preprocessHtmlForPrint(e),i.innerHTML=`
            <article class="mdx-print ${d} ${l}">
                ${a}
                <main class="mdx-print-content">
                    ${e}
                </main>
            </article>
        `,await new Promise(x=>setTimeout(x,300));const h=document.title;r.showFileName===!1?document.title="":(r.title||r.fileName)&&(document.title=this.printTitle(r));const p=this.cleanupAfterPrint(i,m,h);try{window.print()}catch(x){throw p(),x}}printTitle(e){if(!e.fileName)return e.title||"Untitled Document";const t=e.fileName.split(/[\\/]/).pop()||e.fileName,r=t.lastIndexOf(".");return r>0&&r<t.length-1?t.slice(0,r):t}preprocessHtmlForPrint(e){return e.replace(/<details(?![^>]*\bopen\b)([^>]*)>/g,"<details open$1>")}cleanupAfterPrint(e,t,r){let n=!1;const a=()=>{n||(n=!0,clearTimeout(d),document.title=r,window.removeEventListener("afterprint",a),window.removeEventListener("focus",a),e.parentNode&&(e.innerHTML=""),t.parentNode&&document.head.removeChild(t))};window.addEventListener("afterprint",a,{once:!0}),window.addEventListener("focus",a,{once:!0});const d=setTimeout(a,6e4);return a}escapeHtml(e){const t=document.createElement("div");return t.textContent=e,t.innerHTML}destroy(){this.renderer&&(this.renderer.destroy(),this.renderer=null)}};class f{static instance=null;isLoaded=!1;loadPromise=null;config;cdnUrl="";instanceCount=0;renderQueue=new Set;renderTimer=null;constructor(){}static getInstance(){return f.instance||(f.instance=new f),f.instance}registerInstance(e,t){this.instanceCount++,this.instanceCount===1&&(this.config=e,this.cdnUrl=t)}unregisterInstance(){this.instanceCount--,this.instanceCount===0&&this.cleanup()}async load(){if(!this.isLoaded)return this.loadPromise?this.loadPromise:(this.loadPromise=new Promise((e,t)=>{if(window.MathJax?.typesetPromise){this.isLoaded=!0,e();return}window.MathJax=this.config;const r=document.createElement("script");r.src=this.cdnUrl,r.async=!0,r.id="mathjax-script",r.onload=()=>{this.isLoaded=!0,e()},r.onerror=()=>{this.loadPromise=null,t(new Error("Failed to load MathJax"))},document.head.appendChild(r)}),this.loadPromise)}queueRender(e){this.renderQueue.add(e),this.renderTimer&&clearTimeout(this.renderTimer),this.renderTimer=window.setTimeout(()=>{this.flushRenderQueue()},50)}async flushRenderQueue(){if(this.renderQueue.size!==0)try{if(await this.load(),window.MathJax?.startup?.promise&&await window.MathJax.startup.promise,window.MathJax?.typesetPromise){const e=Array.from(this.renderQueue);await window.MathJax.typesetPromise(e)}}catch(e){console.error("MathJax render error:",e)}finally{this.renderQueue.clear(),this.renderTimer=null}}async renderNow(e){try{await this.load(),window.MathJax?.startup?.promise&&await window.MathJax.startup.promise,window.MathJax?.typesetPromise&&await window.MathJax.typesetPromise([e])}catch(t){console.error("MathJax render error:",t)}}cleanup(){this.renderTimer&&(clearTimeout(this.renderTimer),this.renderTimer=null),this.renderQueue.clear()}}class F{name="feature:mathjax";options;manager;cleanupFns=[];constructor(e={}){this.options={cdnUrl:e.cdnUrl||"https://fastly.jsdelivr.net/npm/mathjax@3/es5/tex-mml-chtml.js",config:{tex:{inlineMath:[["$","$"],["\\(","\\)"]],displayMath:[["$$","$$"],["\\[","\\]"]]},...e.config},autoLoad:e.autoLoad===!0},this.manager=f.getInstance(),this.manager.registerInstance(this.options.config,this.options.cdnUrl)}createSyntaxExtension(){return{extensions:[{name:"math-display",level:"block",start:e=>e.match(/^\$\$/)?.index,tokenizer:b("math-display"),renderer:e=>`\\[${e.text}\\]`},{name:"math-inline",level:"inline",start:e=>e.match(/\$/)?.index,tokenizer:b("math-inline"),renderer:e=>`\\(${e.text}\\)`}]}}install(e){e.registerSyntaxExtension(this.createSyntaxExtension()),this.options.autoLoad&&this.manager.load().catch(r=>{console.error("MathJax load error:",r)});const t=e.on("domUpdated",({element:r})=>{k(r)&&this.manager.queueRender(r)});t&&this.cleanupFns.push(t)}async typeset(e){await this.manager.renderNow(e)}destroy(){this.cleanupFns.forEach(e=>e()),this.cleanupFns=[],this.manager.unregisterInstance()}}function k(s){const e=s.textContent??"";return e.includes("\\(")||e.includes("\\[")}class g{static instance=null;isLoaded=!1;loadPromise=null;config;cdnUrl="";instanceCount=0;renderQueues=new Map;renderTimers=new Map;themeChangeCallbacks=new Map;colorSchemeListener=null;constructor(){}static getInstance(){return g.instance||(g.instance=new g),g.instance}registerInstance(e,t,r,n){this.instanceCount++,this.themeChangeCallbacks.set(r,n),this.instanceCount===1?(this.config=e,this.cdnUrl=t,this.setupColorSchemeListener()):JSON.stringify(this.config)!==JSON.stringify(e)&&console.warn("Mermaid config differs between instances. Using first config.")}unregisterInstance(e){this.renderQueues.delete(e);const t=this.renderTimers.get(e);t&&(clearTimeout(t),this.renderTimers.delete(e)),this.themeChangeCallbacks.delete(e),this.instanceCount--,this.instanceCount===0&&this.cleanup()}setupColorSchemeListener(){const e=window.matchMedia("(prefers-color-scheme: dark)");this.colorSchemeListener=()=>{this.themeChangeCallbacks.forEach(t=>t())},e.addEventListener("change",this.colorSchemeListener)}async load(){if(!this.isLoaded)return this.loadPromise?this.loadPromise:(this.loadPromise=new Promise(async(e,t)=>{if(window.mermaid?.run){this.isLoaded=!0,e();return}try{const r=this.cdnUrl?await import(this.cdnUrl):await L(()=>import("./mermaid.core-dbIaHPhQ.js").then(n=>n.bA),__vite__mapDeps([0,1,2,3]),import.meta.url);r.default&&(window.mermaid=r.default),window.mermaid?(window.mermaid.initialize(this.config),this.isLoaded=!0,e()):t(new Error("Mermaid module failed to load"))}catch(r){this.loadPromise=null,t(r)}}),this.loadPromise)}reinitialize(e){this.config=e,this.isLoaded&&window.mermaid&&window.mermaid.initialize(e)}queueRender(e,t){this.renderQueues.has(e)||this.renderQueues.set(e,new Set);const r=this.renderQueues.get(e);t.forEach(d=>r.add(d));const n=this.renderTimers.get(e);n&&clearTimeout(n);const a=window.setTimeout(()=>{this.flushRenderQueue(e)},100);this.renderTimers.set(e,a)}async flushRenderQueue(e){const t=this.renderQueues.get(e);if(!(!t||t.size===0))try{if(await this.load(),window.mermaid?.run){const n=Array.from(t).filter(o=>document.contains(o)&&!o.hasAttribute("data-mermaid-error"));if(n.length===0){t.clear();return}const a=`data-mermaid-instance-${e}`;n.forEach((o,i)=>{o.setAttribute(a,String(i))});const d=n.map((o,i)=>`[${a}="${i}"]`).join(","),l=document.querySelectorAll(d);for(const o of Array.from(l))try{await window.mermaid.run({nodes:document.querySelectorAll(`[${a}="${o.getAttribute(a)}"]`)})}catch(i){const c=o;c.setAttribute("data-mermaid-error","true");const m=P(i),h=c.closest("pre")??c,p=document.createElement("div");p.className="mermaid-error",p.style.cssText="color:var(--color-error,#c0392b);font-size:0.8em;padding:4px 8px;white-space:pre-wrap;",p.textContent=m?`⚠ ${m}`:"⚠ Mermaid render failed",h.parentNode?.insertBefore(p,h.nextSibling),m&&console.warn("[mermaid] render error:",i)}n.forEach(o=>{o.removeAttribute(a)})}}catch(r){console.error(`Mermaid render error for instance ${e}:`,r)}finally{t.clear(),this.renderTimers.delete(e)}}cleanup(){this.renderTimers.forEach(e=>clearTimeout(e)),this.renderTimers.clear(),this.renderQueues.clear(),this.themeChangeCallbacks.clear(),this.colorSchemeListener&&(window.matchMedia("(prefers-color-scheme: dark)").removeEventListener("change",this.colorSchemeListener),this.colorSchemeListener=null)}}function P(s){if(!s)return"";const e=s,t=e.message??e.str;return typeof t=="string"?t.trim():""}class H{name="feature:mermaid";options;manager;cleanupFns=[];instanceId;lastRenderedContainer=null;constructor(e={}){this.options={cdnUrl:e.cdnUrl||"",theme:e.theme||"neutral",darkTheme:e.darkTheme||"dark",mermaidConfig:e.mermaidConfig??{},autoLoad:e.autoLoad===!0},this.instanceId=`${Date.now()}-${Math.random().toString(36).substring(2,11)}`,this.manager=g.getInstance(),this.manager.registerInstance(this.getEffectiveConfig(),this.options.cdnUrl,this.instanceId,()=>{this.onColorSchemeChange()})}getEffectiveConfig(){return{startOnLoad:!1,theme:window.matchMedia("(prefers-color-scheme: dark)").matches?this.options.darkTheme:this.options.theme,suppressErrorRendering:!0,...this.options.mermaidConfig}}onColorSchemeChange(){if(this.manager.reinitialize(this.getEffectiveConfig()),this.lastRenderedContainer){this.lastRenderedContainer.querySelectorAll(".mermaid svg").forEach(t=>{const r=t.closest(".mermaid");r&&(r.removeAttribute("data-mermaid-error"),r.removeAttribute("data-processed"))});const e=this.lastRenderedContainer.querySelectorAll("pre code.language-mermaid");e.length>0&&this.manager.queueRender(this.instanceId,e)}}install(e){this.options.autoLoad&&this.manager.load().catch(r=>{console.error("Mermaid load error:",r)});const t=e.on("domUpdated",async({element:r})=>{try{this.lastRenderedContainer=r;const n=r.querySelectorAll("pre code.language-mermaid");n.length>0&&this.manager.queueRender(this.instanceId,n)}catch(n){console.error("Mermaid plugin error:",n)}});t&&this.cleanupFns.push(t)}destroy(){this.cleanupFns.forEach(e=>e()),this.cleanupFns=[],this.lastRenderedContainer=null,this.manager.unregisterInstance(this.instanceId)}}class _{name="feature:plantuml";options;cleanupFns=[];constructor(e={}){this.options={serverUrl:e.serverUrl?.replace(/\/$/,"")||"https://www.plantuml.com/plantuml",format:e.format||"svg"}}install(e){const t=e.on("domUpdated",({element:r})=>{this.processPlantUML(r)});this.cleanupFns.push(t)}destroy(){this.cleanupFns.forEach(e=>e()),this.cleanupFns=[]}processPlantUML(e){e.querySelectorAll("pre code.language-plantuml, pre code.language-puml").forEach(r=>{const n=r.parentElement;if(!n)return;const a=r.textContent||"";if(!a.trim())return;const d=this.encodePlantUML(a.trim()),l=`${this.options.serverUrl}/${this.options.format}/~h${d}`,o=document.createElement("div");o.className="mdx-plantuml-container";const i=document.createElement("img");i.src=l,i.alt="PlantUML Diagram",i.loading="lazy",i.onerror=()=>{o.innerHTML='<div class="mdx-plantuml-error">PlantUML load failed</div>',o.appendChild(n)},o.appendChild(i),n.replaceWith(o)})}encodePlantUML(e){let t="";const r=new TextEncoder().encode(e);for(let n=0;n<r.length;n++)t+=r[n].toString(16).padStart(2,"0");return t}}function w(s){return!!s&&!/^(?:[a-z][a-z0-9+.-]*:|[\\/#?]|@asset\/)/i.test(s)}class U{lifetime=new AbortController;urls=new Map;install(e){e.getAssets()?.readDocumentImage&&e.registerSyntaxExtension({renderer:{image(t){if(!w(t.href)||/^(?:(?:video|file)\[[^\]]*\]|embed)$/.test(t.text))return!1;const r=t.title?` title="${y(t.title)}"`:"";return`<img data-mdx-document-image="${y(t.href)}" alt="${y(t.text)}"${r}>`}}})}update(e,t,r,n){const a=r.getAssets();if(!a?.readDocumentImage)return;for(const[o,i]of this.urls)t.contains(o)||(URL.revokeObjectURL(i),this.urls.delete(o));const d=n?AbortSignal.any([n,this.lifetime.signal]):this.lifetime.signal,l=new Map;for(const o of e.querySelectorAll("img[data-mdx-document-image]")){const i=o.dataset.mdxDocumentImage;if(!w(i))continue;let c=l.get(i);c||(c=this.read(a,i,d),l.set(i,c)),this.present(o,i,t,d,c,r)}}async read(e,t,r){const n=S(),a=performance.now();try{r.throwIfAborted();const d=await e.readDocumentImage(t,r);return console.debug("[mdx] document.image",{operationId:n,stage:"read",result:"success",bytes:d.data.byteLength,durationMs:performance.now()-a}),d}catch(d){throw r.aborted||console.warn("[mdx] document.image",{operationId:n,stage:"read",result:"failure",code:v(d),durationMs:performance.now()-a}),d}}async present(e,t,r,n,a,d){try{const{data:l,mimeType:o}=await a;if(n.aborted||!r.contains(e))return;const i=URL.createObjectURL(new Blob([l],{type:o}));this.urls.set(e,i),e.src=i,e.dataset.originalSrc=t}catch(l){if(n.aborted||!r.contains(e))return;const o=v(l);e.dataset.mdxAssetError=o;const i=`editor.image.${o}`,c=d.translate?.(i)??i;e.title=c===i?u(i):c,e.alt=[e.alt,e.title].filter(Boolean).join(" · ")}finally{delete e.dataset.mdxDocumentImage}}destroy(){this.lifetime.abort();for(const e of this.urls.values())URL.revokeObjectURL(e);this.urls.clear()}}function v(s){if(s instanceof URIError)return"EINVAL";const e=s?.code;return e&&["ENOENT","EACCES","EINVAL","EFBIG"].includes(e)?e:"EIO"}class q{name="core:asset-resolver";priority=95;createdUrls=new Set;documentImages=new U;constructor(e={}){}install(e){this.documentImages.install(e),e.on("domUpdated",async t=>{this.documentImages.update(t.element,t.root??t.element,e,t.signal),await this.resolveAssets(t.element,e)}),e.registerCommand?.("pruneAssets",async()=>await this.pruneUnusedAssets(e))}async resolveAssets(e,t){const r=t.getAssets();if(!r)return;const n=l=>r.read(l),a=e.querySelectorAll("[src], [href]"),d=[];for(const l of a){const o=l.hasAttribute("src")?"src":"href",i=l.getAttribute(o);if(!i||l.hasAttribute("data-original-src")||!i.startsWith("@asset/"))continue;const c=i.slice(7);d.push(n(c).then(m=>{if(!m)return;const h=r.mimeType?.(c)??"application/octet-stream",p=URL.createObjectURL(new Blob([m],{type:h}));this.createdUrls.add(p),l.setAttribute(o,p),l.setAttribute("data-original-src",i),l.tagName==="IMG"&&l.removeAttribute("srcset")}).catch(()=>{console.warn("[AssetResolver] Resolve error:",c)}))}await Promise.all(d)}async pruneUnusedAssets(e){return e.getAssets()?.prune?.()??0}destroy(){this.documentImages.destroy(),this.createdUrls.forEach(e=>URL.revokeObjectURL(e)),this.createdUrls.clear()}}export{q as A,N as D,F as M,_ as P,T as R,H as a,R as b,S as r};
