const __vite__mapDeps=(i,m=__vite__mapDeps,d=(m.f||(m.f=["./mermaid.core-B9E6c2yU.js","./index-qSorLr1J.js","./index-SIObeQ7V.css","./step-DYkdTxz9.js","./worker-tokenizers-BMk1b518.js"])))=>i.map(i=>d[i]);
import{O as h,a6 as y}from"./mdx-renderer-B1QFi5nw.js";import{_ as c}from"./index-qSorLr1J.js";function b(o){return["small","normal","large"].map((e,t)=>`<button type="button" data-size="${e}" style="flex:1;padding:12px 20px;border:2px solid #d0d5dd;border-radius:8px;background:#fff;cursor:pointer;font-size:14px;">
            <div style="font-weight:600;margin-bottom:4px;">${h("print."+e,o)}</div>
            <div style="color:#656d76;font-size:12px;">${12+t*2}px</div>
        </button>`).join("")}function w(o,e){const t=document.createElement("div");return t.style.cssText="position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,0.4);",t.innerHTML=`<div role="dialog" aria-modal="true" aria-label="${h("print.options",e)}" style="background:#fff;border-radius:12px;padding:24px;min-width:320px;box-shadow:0 8px 32px rgba(0,0,0,0.2);">
        <div style="font-size:16px;font-weight:600;margin-bottom:16px;">${h("print.options",e)}</div>
        <label style="display:flex;align-items:center;gap:8px;margin-bottom:16px;font-size:14px;">
            <input type="checkbox" data-show-file-name ${o?"checked":""}>${h("print.showFileName",e)}
        </label>
        <div style="font-size:14px;margin-bottom:8px;">${h("print.fontSize",e)}</div>
        <div style="display:flex;gap:12px;margin-bottom:16px;">${b(e)}</div>
        <div style="display:flex;justify-content:flex-end;gap:8px;">
            <button type="button" id="mdx-print-cancel" style="padding:8px 16px;border:1px solid #d0d5dd;border-radius:6px;background:#fff;cursor:pointer;font-size:13px;">${h("print.cancel",e)}</button>
        </div>
    </div>`,t}function v(o,e){return new Promise(t=>{const r=w(o,e),i=a=>{const d=r.querySelector("[data-show-file-name]").checked;r.remove(),document.removeEventListener("keydown",n),t(a?{fontSize:a,showFileName:d}:null)},n=a=>{a.key==="Escape"&&i()};r.addEventListener("click",a=>{const d=a.target.closest("[data-size],#mdx-print-cancel");d?i(d.dataset.size):a.target===r&&i()}),document.addEventListener("keydown",n),document.body.append(r),r.querySelector("[data-show-file-name]").focus()})}const L=`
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

.mdx-print-content { min-width: 0; overflow-wrap: anywhere; }`;let z=class{constructor(e={}){this.rendererOptions=e}renderer=null;getRenderer(){return this.renderer||(this.renderer=new y({...this.rendererOptions})),this.renderer}getStyles(e){let t=L;if(e.pageSize&&e.pageSize!=="A4"&&(t+=`
@page { size: ${e.pageSize}; }`),e.fontSize){const i={small:"12px",normal:"14px",large:"16px"}[e.fontSize]||"14px";t+=`
.mdx-print { font-size: ${i}; }`}if(e.styles){const r=Array.isArray(e.styles)?e.styles.join(`
`):e.styles;t+=`
/* Custom Styles */
`+r}return t}async resolvePrintOptions(e){if(e.fontSize)return e;const t=await v(e.showFileName!==!1,e.locale);return t?{...e,...t}:null}buildHeader(e){if(!e.showHeader)return"";const t=this.printTitle(e),r=e.headerMeta||{};let i="";return r.author&&(i+=`<span class="mdx-print-header__meta-item">${this.escapeHtml(r.author)}</span>`),r.date&&(i+=`<span class="mdx-print-header__meta-item">${this.escapeHtml(r.date)}</span>`),r.version&&(i+=`<span class="mdx-print-header__meta-item">v${this.escapeHtml(r.version)}</span>`),e.showFileName===!1&&!i?"":`
            <header class="mdx-print-header">
                ${e.showFileName===!1?"":`<h1 class="mdx-print-header__title">${this.escapeHtml(t)}</h1>`}
                ${i?`<div class="mdx-print-header__meta">${i}</div>`:""}
            </header>
        `}async renderForPrint(e,t={}){const r=this.getRenderer(),i=document.createElement("div");i.style.cssText="position:absolute;left:-9999px;visibility:hidden;",document.body.appendChild(i);try{await r.render(i,e);let n=i.innerHTML;return t.beforePrint&&(n=t.beforePrint(n)),n}finally{document.body.removeChild(i)}}async print(e,t={}){const r=await this.resolvePrintOptions(t);if(!r)return;const i=await this.renderForPrint(e,r);await this.printFromHtml(i,r)}async printFromHtml(e,t={}){const r=await this.resolvePrintOptions(t);if(!r)return;const i=this.getStyles(r),n=this.buildHeader(r),a=r.variant==="compact"?"mdx-print--compact":"",d=n.trim()?"":"mdx-print--no-header",s="mdx-print-overlay";let l=document.getElementById(s);l||(l=document.createElement("div"),l.id=s,document.body.appendChild(l));const p="mdx-print-overlay-style";let m=document.getElementById(p);m||(m=document.createElement("style"),m.id=p,document.head.appendChild(m)),m.textContent=`
            #${s} { display: none; }
            @media print {
                html, body {
                    overflow: visible !important;
                    height: auto !important;
                    position: static !important;
                }
                body > *:not(#${s}) { display: none !important; }
                #${s} {
                    display: block !important;
                    position: static !important;
                    width: auto !important;
                    overflow: visible !important;
                    height: auto !important;
                }
            }
            ${i}
        `,e=this.preprocessHtmlForPrint(e),l.innerHTML=`
            <article class="mdx-print ${a} ${d}">
                ${n}
                <main class="mdx-print-content">
                    ${e}
                </main>
            </article>
        `,await new Promise(x=>setTimeout(x,300));const g=document.title;r.showFileName===!1?document.title="":(r.title||r.fileName)&&(document.title=this.printTitle(r));const u=this.cleanupAfterPrint(l,m,g);try{window.print()}catch(x){throw u(),x}}printTitle(e){if(!e.fileName)return e.title||"Untitled Document";const t=e.fileName.split(/[\\/]/).pop()||e.fileName,r=t.lastIndexOf(".");return r>0&&r<t.length-1?t.slice(0,r):t}preprocessHtmlForPrint(e){return e.replace(/<details(?![^>]*\bopen\b)([^>]*)>/g,"<details open$1>")}cleanupAfterPrint(e,t,r){let i=!1;const n=()=>{i||(i=!0,clearTimeout(a),document.title=r,window.removeEventListener("afterprint",n),window.removeEventListener("focus",n),e.parentNode&&(e.innerHTML=""),t.parentNode&&document.head.removeChild(t))};window.addEventListener("afterprint",n,{once:!0}),window.addEventListener("focus",n,{once:!0});const a=setTimeout(n,6e4);return n}escapeHtml(e){const t=document.createElement("div");return t.textContent=e,t.innerHTML}destroy(){this.renderer&&(this.renderer.destroy(),this.renderer=null)}};class f{static instance=null;isLoaded=!1;loadPromise=null;config;cdnUrl="";instanceCount=0;renderQueues=new Map;renderTimers=new Map;themeChangeCallbacks=new Map;removeColorSchemeListener;constructor(){}static getInstance(){return f.instance||(f.instance=new f),f.instance}registerInstance(e,t,r,i){this.instanceCount++,this.themeChangeCallbacks.set(r,i),this.instanceCount===1?(this.config=e,this.cdnUrl=t,this.setupColorSchemeListener()):JSON.stringify(this.config)!==JSON.stringify(e)&&console.warn("Mermaid config differs between instances. Using first config.")}unregisterInstance(e){this.renderQueues.delete(e);const t=this.renderTimers.get(e);t&&(clearTimeout(t),this.renderTimers.delete(e)),this.themeChangeCallbacks.delete(e),this.instanceCount--,this.instanceCount===0&&this.cleanup()}setupColorSchemeListener(){const e=window.matchMedia("(prefers-color-scheme: dark)"),t=()=>{this.themeChangeCallbacks.forEach(r=>r())};e.addEventListener("change",t),this.removeColorSchemeListener=()=>e.removeEventListener("change",t)}async load(){if(!this.isLoaded)return this.loadPromise?this.loadPromise:(this.loadPromise=new Promise(async(e,t)=>{if(window.mermaid?.run){this.isLoaded=!0,e();return}try{const r=this.cdnUrl?await import(this.cdnUrl):await c(()=>import("./mermaid.core-B9E6c2yU.js").then(i=>i.b6),__vite__mapDeps([0,1,2,3,4]),import.meta.url);r.default&&(window.mermaid=r.default),window.mermaid?(window.mermaid.initialize(this.config),this.isLoaded=!0,e()):t(new Error("Mermaid module failed to load"))}catch(r){this.loadPromise=null,t(r)}}),this.loadPromise)}reinitialize(e){this.config=e,this.isLoaded&&window.mermaid&&window.mermaid.initialize(e)}queueRender(e,t){this.renderQueues.has(e)||this.renderQueues.set(e,new Set);const r=this.renderQueues.get(e);t.forEach(a=>r.add(a));const i=this.renderTimers.get(e);i&&clearTimeout(i);const n=window.setTimeout(()=>{this.flushRenderQueue(e)},100);this.renderTimers.set(e,n)}async flushRenderQueue(e){const t=this.renderQueues.get(e);if(!(!t||t.size===0))try{if(await this.load(),window.mermaid?.run){const i=Array.from(t).filter(s=>document.contains(s)&&!s.hasAttribute("data-mermaid-error"));if(i.length===0){t.clear();return}const n=`data-mermaid-instance-${e}`;i.forEach((s,l)=>{s.setAttribute(n,String(l))});const a=i.map((s,l)=>`[${n}="${l}"]`).join(","),d=document.querySelectorAll(a);for(const s of Array.from(d))try{await window.mermaid.run({nodes:document.querySelectorAll(`[${n}="${s.getAttribute(n)}"]`)})}catch(l){const p=s;p.setAttribute("data-mermaid-error","true");const m=E(l),g=p.closest("pre")??p,u=document.createElement("div");u.className="mermaid-error",u.style.cssText="color:var(--color-error,#c0392b);font-size:0.8em;padding:4px 8px;white-space:pre-wrap;",u.textContent=m?`⚠ ${m}`:"⚠ Mermaid render failed",g.parentNode?.insertBefore(u,g.nextSibling),m&&console.warn("[mermaid] render error:",l)}i.forEach(s=>{s.removeAttribute(n)})}}catch(r){console.error(`Mermaid render error for instance ${e}:`,r)}finally{t.clear(),this.renderTimers.delete(e)}}cleanup(){this.renderTimers.forEach(e=>clearTimeout(e)),this.renderTimers.clear(),this.renderQueues.clear(),this.themeChangeCallbacks.clear(),this.removeColorSchemeListener?.(),this.removeColorSchemeListener=void 0}}function E(o){if(!o)return"";const e=o,t=e.message??e.str;return typeof t=="string"?t.trim():""}class I{name="feature:mermaid";options;manager;cleanupFns=[];instanceId;lastRenderedContainer=null;constructor(e={}){this.options={cdnUrl:e.cdnUrl||"",theme:e.theme||"neutral",darkTheme:e.darkTheme||"dark",mermaidConfig:e.mermaidConfig??{},autoLoad:e.autoLoad===!0},this.instanceId=`${Date.now()}-${Math.random().toString(36).substring(2,11)}`,this.manager=f.getInstance(),this.manager.registerInstance(this.getEffectiveConfig(),this.options.cdnUrl,this.instanceId,()=>{this.onColorSchemeChange()})}getEffectiveConfig(){return{startOnLoad:!1,theme:window.matchMedia("(prefers-color-scheme: dark)").matches?this.options.darkTheme:this.options.theme,suppressErrorRendering:!0,...this.options.mermaidConfig}}onColorSchemeChange(){if(this.manager.reinitialize(this.getEffectiveConfig()),this.lastRenderedContainer){this.lastRenderedContainer.querySelectorAll(".mermaid svg").forEach(t=>{const r=t.closest(".mermaid");r&&(r.removeAttribute("data-mermaid-error"),r.removeAttribute("data-processed"))});const e=this.lastRenderedContainer.querySelectorAll("pre code.language-mermaid");e.length>0&&this.manager.queueRender(this.instanceId,e)}}install(e){this.options.autoLoad&&this.manager.load().catch(r=>{console.error("Mermaid load error:",r)});const t=e.on("domUpdated",async({element:r})=>{try{this.lastRenderedContainer=r;const i=r.querySelectorAll("pre code.language-mermaid");i.length>0&&this.manager.queueRender(this.instanceId,i)}catch(i){console.error("Mermaid plugin error:",i)}});t&&this.cleanupFns.push(t)}destroy(){this.cleanupFns.forEach(e=>e()),this.cleanupFns=[],this.lastRenderedContainer=null,this.manager.unregisterInstance(this.instanceId)}}async function _(o){const{default:e}=await c(async()=>{const{default:t}=await import("./c4-DQx8uCHP.js");return{default:t}},[],import.meta.url);(o.PLANTUML_STDLIB??={}).c4??=e}function S(o=globalThis){o.PLANTUML_STDLIB_LOADER||o.PLANTUML_STDLIB_BASE||(o.PLANTUML_STDLIB_LOADER=(e,t,r)=>{let i;switch(e){case"c4.min.js":i=_(o);break;case"themes.js":i=c(()=>import("./themes-C_PmZmOT.js"),[],import.meta.url);break;case"emoji.js":i=c(()=>import("./emoji-CGGeYOlj.js"),[],import.meta.url);break;case"openiconic.js":i=c(()=>import("./openiconic-DFliHGkK.js"),[],import.meta.url);break;default:r("PLANTUML_LIBRARY_UNAVAILABLE");return}i.then(()=>t(),()=>r("PLANTUML_LIBRARY_LOAD_FAILED"))})}async function T(){const{default:o}=await c(async()=>{const{default:e}=await import("./plantuml-BVsO0UGQ.js");return{default:e}},[],import.meta.url);return import(o)}async function A(o){const[e,t]=await Promise.all([T(),c(()=>import("./viz-eqtV3rmm.js"),[],import.meta.url)]),r=globalThis;r.PLANTUML_VIZ??=t,S();const i=(/^@start/im.test(o)?o:`@startuml
${o}
@enduml`).split(/\r?\n/),n=await new Promise((a,d)=>e.renderToString(i,a,d));if(!n.includes("<svg"))throw new Error("PLANTUML_INVALID_SVG");return"data:image/svg+xml;charset=utf-8,"+encodeURIComponent(n)}class ${constructor(e={}){this.options=e}name="feature:plantuml";cleanup;pending=new WeakSet;install(e){this.cleanup=e.on("domUpdated",({element:t})=>{for(const r of t.querySelectorAll('pre code:is([class~="language-plantuml" i],[class~="language-puml" i],[class~="language-platuml" i])')){const i=r.textContent?.trim();i&&!this.pending.has(r)&&this.render(r,i,e.pluginManager.instanceId)}})}destroy(){this.cleanup?.(),this.cleanup=void 0}async image(e){const t=this.options.serverUrl?.replace(/\/$/,"");if(!t)return A(e);const r=Array.from(new TextEncoder().encode(e),i=>i.toString(16).padStart(2,"0")).join("");return`${t}/${this.options.format||"svg"}/~h${r}`}async render(e,t,r){this.pending.add(e);const i=e.parentElement,n=performance.now(),a=document.createElement("div"),d=document.createElement("img");a.className="mdx-plantuml-container";const s=()=>{!i||!this.cleanup||(console.warn("editor.diagram",{operationId:r,operation:"plantuml",stage:"render",result:"failure",code:"PLANTUML_RENDER_FAILED",durationMs:performance.now()-n}),a.replaceWith(i))};try{const l=await this.image(t);if(!this.cleanup||!i?.parentNode||e.textContent?.trim()!==t)return;d.alt="PlantUML Diagram",d.onerror=s,d.src=l,a.append(d),i.replaceWith(a)}catch{s()}}}export{z as D,I as M,$ as P};
