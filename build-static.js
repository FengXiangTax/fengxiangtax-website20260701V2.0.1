#!/usr/bin/env node
/**
 * build-static.js — 烽享财税官网详情页静态化构建脚本
 *
 * 解决 ISS-001 / ISS-002 / ISS-003（2026-12-14 AI 引用检测报告）：
 * 1. 把 news-detail.html（JS 渲染的文章）固化为 news-1.html ~ news-11.html
 * 2. 把 case-detail.html（JS 渲染的案例）固化为 case-1.html ~ case-17.html
 *    每个静态页包含：正文全文、per-page title/description、带编号 canonical、
 *    Article/FAQPage/BreadcrumbList JSON-LD
 * 3. 旧模板页改为 302 式 JS 跳转兜底（news-detail.html?id=N → news-N.html）
 * 4. sitemap.xml 自动重生成（含 17 个案例 URL + 真实 lastmod）
 * 5. 全站内链 / cases.html ItemList / llms.txt 同步替换为新 URL
 *
 * 用法：node build-static.js
 * 重复运行安全（幂等）：静态页每次按模板重新生成。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = __dirname;
const SITE = 'https://www.fengxiangld.cn';
const BUILD_DATE = new Date().toISOString().slice(0, 10);

function read(f) { return fs.readFileSync(path.join(ROOT, f), 'utf8'); }
function write(f, s) { fs.writeFileSync(path.join(ROOT, f), s); console.log('  写入 ' + f + ' (' + (s.length / 1024).toFixed(1) + ' KB)'); }
function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
function stripTags(s) { return String(s).replace(/<[^>]+>/g, ''); }

// ---------- 沙箱：跑模板里的渲染 JS，捕获渲染结果 ----------
function makeSandbox(urlSearch) {
  const captured = { html: {}, text: {}, title: '', domReady: null };
  const elStub = (id) => ({
    set textContent(v) { captured.text[id] = v; }, get textContent() { return captured.text[id] || ''; },
    set innerHTML(v) { captured.html[id] = v; }, get innerHTML() { return captured.html[id] || ''; },
    addEventListener() {}, appendChild() {}, removeChild() {},
    querySelector() { return elStub(id + '_q'); }, querySelectorAll() { return []; },
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    style: {}, setAttribute() {}, getAttribute() { return null; }
  });
  const ctx = {
    URLSearchParams, URL, console,
    window: {
      location: { href: SITE + '/x.html' + urlSearch, search: urlSearch },
      scrollTo() {}, addEventListener() {}, open() {}
    },
    document: {
      set title(v) { captured.title = v; }, get title() { return captured.title; },
      getElementById: elStub,
      addEventListener(ev, cb) { if (ev === 'DOMContentLoaded') captured.domReady = cb; },
      querySelector() { return elStub('_q'); }, querySelectorAll() { return []; },
      createElement() { return elStub('_c'); }, body: elStub('_body')
    }
  };
  ctx.globalThis = ctx;
  return { ctx, captured, run(code) { vm.createContext(ctx); vm.runInContext(code, ctx); } };
}

function extractBetween(html, startMarker, endMarker, label) {
  const a = html.indexOf(startMarker);
  if (a < 0) throw new Error('未找到起始标记: ' + label);
  const b = html.indexOf(endMarker, a);
  if (b < 0) throw new Error('未找到结束标记: ' + label);
  return html.slice(a + startMarker.length, b);
}

function replaceOnce(html, from, to, label) {
  if (!html.includes(from)) throw new Error('替换锚点未命中: ' + label);
  return html.replace(from, to);
}

// ---------- 1. 文章静态页（news-N.html） ----------
const newsTpl = read('news-detail.html');
const newsScript = '(function() {' + extractBetween(newsTpl, '<script>\n    (function() {', '})();\n  </script>', 'news 渲染脚本') + '})();';
// 删除渲染块/动态 schema 块用正则（正文内已确认不含 })(); 与 </script> 字面量）
const NEWS_RENDER_RE = /<script>\s*\(function\(\) \{[\s\S]*?\}\)\(\);\s*<\/script>/;
const NEWS_SCHEMA_RE = /<!-- Article \+ BreadcrumbList Schema 自动注入[\s\S]*?<script>\s*function injectArticleSchema\(\)[\s\S]*?<\/script>/;
// 旧详情 URL → 新静态 URL（保留 .html 后缀）
function replaceDetailUrls(s) {
  return s.replace(/news-detail\.html\?id=(\d+)/g, 'news-$1.html')
          .replace(/case-detail\.html\?id=(\d+)/g, 'case-$1.html');
}

const newsCount = (newsScript.match(/\bid:\s*\d+/g) || []).length;
console.log('news-detail: 检测到 ' + newsCount + ' 篇文章');
const newsPages = [];
for (let id = 1; id <= newsCount; id++) {
  const sb = makeSandbox('?id=' + id);
  sb.run(newsScript);
  const articles = sb.ctx.window.articles;
  if (!articles) throw new Error('window.articles 未暴露');
  const article = articles.find(x => x.id === id);
  if (!article) throw new Error('文章 id=' + id + ' 未找到');
  const content = sb.captured.html['articleContainer'];
  const breadcrumb = sb.captured.text['articleBreadcrumb'];
  const title = sb.captured.title;
  if (!content || !title) throw new Error('文章 id=' + id + ' 渲染捕获失败');
  const desc = stripTags(article.body[0]).slice(0, 150) + '…';
  const url = SITE + '/news-' + id + '.html';
  const section = article.category === 'policy' ? '政策解读' : article.category === 'industry' ? '行业资讯' : '公司动态';

  const jsonld = [];
  jsonld.push(JSON.stringify({
    '@context': 'https://schema.org', '@type': 'Article',
    headline: article.title, description: desc,
    datePublished: article.date, dateModified: article.date,
    author: { '@type': 'Organization', name: '烽享财税', url: SITE },
    publisher: { '@type': 'Organization', name: '烽享财税', logo: { '@type': 'ImageObject', url: SITE + '/images/logo.png' } },
    articleSection: section, inLanguage: 'zh-CN',
    mainEntityOfPage: url, url, image: SITE + '/images/logo.png'
  }, null, 2));
  if (article.faq && article.faq.length) {
    jsonld.push(JSON.stringify({
      '@context': 'https://schema.org', '@type': 'FAQPage',
      mainEntity: article.faq.map(f => ({
        '@type': 'Question', name: f.q,
        acceptedAnswer: { '@type': 'Answer', text: f.a }
      }))
    }, null, 2));
  }
  jsonld.push(JSON.stringify({
    '@context': 'https://schema.org', '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: '首页', item: SITE + '/' },
      { '@type': 'ListItem', position: 2, name: '行业动态', item: SITE + '/news.html' },
      { '@type': 'ListItem', position: 3, name: article.title, item: url }
    ]
  }, null, 2));

  newsPages.push({ id, title, desc, url, content, breadcrumb, jsonld });
}

function buildNewsPage(pg) {
  let html = newsTpl;
  html = replaceOnce(html, '<title>行业详情 - 烽享财税</title>', '<title>' + esc(pg.title) + '</title>', 'news title');
  html = replaceOnce(html, '<meta name="description" content="烽享财税行业详情，财税政策深度解读、行业前沿资讯、公司最新动态。">', '<meta name="description" content="' + esc(pg.desc) + '">', 'news desc');
  const newsCanonRe = /<link rel="canonical" href="https:\/\/www\.fengxiangld\.cn\/news-detail(\.html)?">/;
  if (newsCanonRe.test(html)) html = html.replace(newsCanonRe, '<link rel="canonical" href="' + pg.url + '">');
  else html = replaceOnce(html, '<link rel="canonical" href="https://www.fengxiangld.cn/news.html">', '<link rel="canonical" href="' + pg.url + '">', 'news canonical');
  html = replaceOnce(html, '<div class="article-container" id="articleContainer">\n        <div class="article-loading">加载中...</div>\n      </div>',
    '<div class="article-container" id="articleContainer">\n        ' + pg.content + '\n      </div>', 'news 容器');
  html = replaceOnce(html, '<span class="current" id="articleBreadcrumb">行业详情</span>', '<span class="current" id="articleBreadcrumb">' + esc(pg.breadcrumb || pg.title) + '</span>', 'news 面包屑');
  // 移除渲染脚本与动态 schema 注入（内容已固化）
  html = html.replace(NEWS_RENDER_RE, '<!-- 正文已由 build-static.js 固化为静态 HTML -->');
  html = html.replace(NEWS_SCHEMA_RE, '');
  // 注入静态 JSON-LD
  html = replaceOnce(html, '</head>', '<script type="application/ld+json">\n' + pg.jsonld.join('\n</script>\n<script type="application/ld+json">\n') + '\n</script>\n</head>', 'news jsonld');
  // 兜底：内容里如有旧详情链接则替换
  html = replaceDetailUrls(html);
  return html;
}

console.log('\n生成文章静态页:');
for (const pg of newsPages) write('news-' + pg.id + '.html', buildNewsPage(pg));

// ---------- 2. 案例静态页（case-N.html） ----------
const caseTpl = read('case-detail.html');
const caseScript = extractBetween(caseTpl, '    // ============ Case Data ============', 'document.addEventListener(\'DOMContentLoaded\', renderCase);\n  </script>', 'case 渲染脚本') +
  'document.addEventListener(\'DOMContentLoaded\', renderCase);';
const CASE_RENDER_RE = /<script>\s*\/\/ ============ Case Data ============[\s\S]*?document\.addEventListener\('DOMContentLoaded', renderCase\);\s*<\/script>/;

const sb2 = makeSandbox('?id=1');
sb2.run(caseScript);
const casesData = sb2.ctx.cases || (() => {
  // cases 是顶层 var 声明，vm context 里通过 this 不可直接取——从 renderCase 闭包外暴露：
  return null;
})();
// 顶层 var 在 vm 上下文里挂在全局对象上
const casesArr = sb2.ctx.cases;
if (!casesArr) throw new Error('cases 数组未暴露');
console.log('case-detail: 检测到 ' + casesArr.length + ' 个案例');

const casePages = [];
for (const item of casesArr) {
  const s = makeSandbox('?id=' + item.id);
  s.run(caseScript);
  if (!s.captured.domReady) throw new Error('renderCase 未注册');
  s.captured.domReady();
  const content = s.captured.html['caseContent'];
  const title = s.captured.title;
  const breadcrumb = s.captured.text['breadcrumbTitle'];
  if (!content || !title) throw new Error('案例 id=' + item.id + ' 渲染捕获失败');
  const url = SITE + '/case-' + item.id + '.html';
  const yearMatch = String(item.year).match(/\d{4}/);
  const jsonld = [];
  jsonld.push(JSON.stringify({
    '@context': 'https://schema.org', '@type': 'Article',
    headline: item.title, description: item.summary,
    articleSection: item.industry,
    datePublished: yearMatch ? yearMatch[0] : '2025', dateModified: yearMatch ? yearMatch[0] : '2025',
    about: '企业规模：' + item.scale,
    author: { '@type': 'Organization', name: '烽享财税', url: SITE },
    publisher: { '@type': 'Organization', name: '烽享财税', logo: { '@type': 'ImageObject', url: SITE + '/images/logo.png' } },
    inLanguage: 'zh-CN', mainEntityOfPage: url, url
  }, null, 2));
  jsonld.push(JSON.stringify({
    '@context': 'https://schema.org', '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: '首页', item: SITE + '/' },
      { '@type': 'ListItem', position: 2, name: '客户案例', item: SITE + '/cases.html' },
      { '@type': 'ListItem', position: 3, name: item.title, item: url }
    ]
  }, null, 2));
  casePages.push({ id: item.id, title, desc: item.summary, url, content, breadcrumb, jsonld, industry: item.industry });
}

function buildCasePage(pg) {
  let html = caseTpl;
  html = replaceOnce(html, '<title>案例详情 - 烽享财税</title>', '<title>' + esc(pg.title) + '</title>', 'case title');
  html = replaceOnce(html, '<meta name="description" content="烽享财税客户成功案例详情，完整落地过程与逻辑解析。">', '<meta name="description" content="' + esc(pg.desc) + '">', 'case desc');
  const caseCanonRe = /<link rel="canonical" href="https:\/\/www\.fengxiangld\.cn\/case-detail(\.html)?">/;
  if (caseCanonRe.test(html)) html = html.replace(caseCanonRe, '<link rel="canonical" href="' + pg.url + '">');
  else html = replaceOnce(html, '<link rel="canonical" href="https://www.fengxiangld.cn/cases.html">', '<link rel="canonical" href="' + pg.url + '">', 'case canonical');
  html = replaceOnce(html, '<div class="detail-container" id="caseContent"></div>', '<div class="detail-container" id="caseContent">' + pg.content + '</div>', 'case 容器');
  html = replaceOnce(html, '<span class="current" id="breadcrumbTitle">案例详情</span>', '<span class="current" id="breadcrumbTitle">' + esc(pg.breadcrumb || pg.title) + '</span>', 'case 面包屑');
  // 移除渲染脚本与 noscript 归档（内容已固化）
  html = html.replace(CASE_RENDER_RE, '<!-- 正文已由 build-static.js 固化为静态 HTML -->');
  html = html.replace(/<noscript>[\s\S]*?<\/noscript>/, '');
  html = replaceOnce(html, '</head>', '<script type="application/ld+json">\n' + pg.jsonld.join('\n</script>\n<script type="application/ld+json">\n') + '\n</script>\n</head>', 'case jsonld');
  // ItemList JSON-LD 与内容里的旧链接替换
  html = replaceDetailUrls(html);
  return html;
}

console.log('\n生成案例静态页:');
for (const pg of casePages) write('case-' + pg.id + '.html', buildCasePage(pg));

// ---------- 3. 旧模板页：canonical 指向列表页 + JS 跳转兜底 ----------
console.log('\n改造旧模板页:');
let newsTplNew = newsTpl;
if (!newsTplNew.includes('canonical" href="https://www.fengxiangld.cn/news.html"')) {
  newsTplNew = newsTplNew.replace('<link rel="canonical" href="https://www.fengxiangld.cn/news-detail.html">', '<link rel="canonical" href="https://www.fengxiangld.cn/news.html">');
}
if (!newsTplNew.includes('兼容跳转')) {
  newsTplNew = newsTplNew.replace('</head>', '<script>\n    // 旧文章详情页兼容跳转到静态页\n    (function(){\n      var id = parseInt(new URLSearchParams(window.location.search).get("id"), 10);\n      if (id >= 1 && id <= ' + newsCount + ') { window.location.replace("news-" + id + ".html"); }\n    })();\n  </script>\n</head>');
}
// schema 注入脚本里的 url 拼接改为新地址
newsTplNew = newsTplNew.replace('"url": "https://www.fengxiangld.cn/news-detail.html?id=" + id', '"url": "https://www.fengxiangld.cn/news-" + id + ".html"');
write('news-detail.html', newsTplNew);

let caseTplNew = caseTpl;
if (!caseTplNew.includes('canonical" href="https://www.fengxiangld.cn/cases.html"')) {
  caseTplNew = caseTplNew.replace('<link rel="canonical" href="https://www.fengxiangld.cn/case-detail.html">', '<link rel="canonical" href="https://www.fengxiangld.cn/cases.html">');
}
if (!caseTplNew.includes('兼容跳转')) {
  caseTplNew = caseTplNew.replace('</head>', '<script>\n    // 旧案例详情页兼容跳转到静态页\n    (function(){\n      var id = parseInt(new URLSearchParams(window.location.search).get("id"), 10);\n      if (id >= 1 && id <= ' + casesArr.length + ') { window.location.replace("case-" + id + ".html"); }\n    })();\n  </script>\n</head>');
}
caseTplNew = replaceDetailUrls(caseTplNew);
write('case-detail.html', caseTplNew);

// ---------- 4. 列表页内链 + ItemList 替换 ----------
console.log('\n更新列表页内链:');
write('news.html', replaceDetailUrls(read('news.html')));
write('cases.html', replaceDetailUrls(read('cases.html')));

// ---------- 5. sitemap.xml 重生成 ----------
console.log('\n重生成 sitemap.xml:');
const mainPages = [
  ['/', '1.0', 'weekly'],
  ['services.html', '0.9', 'monthly'],
  ['service-flexible.html', '0.8', 'monthly'],
  ['service-invoice.html', '0.8', 'monthly'],
  ['service-business.html', '0.8', 'monthly'],
  ['service-tax.html', '0.8', 'monthly'],
  ['service-enterprise.html', '0.8', 'monthly'],
  ['about.html', '0.7', 'monthly'],
  ['cases.html', '0.8', 'weekly'],
  ['news.html', '0.8', 'daily'],
  ['faq.html', '0.7', 'monthly'],
  ['contact.html', '0.6', 'monthly'],
  ['pricing.html', '0.7', 'monthly'],
  ['knowledge.html', '0.7', 'monthly'],
  ['choose.html', '0.6', 'monthly']
];
function lastmodOf(file) {
  try { return fs.statSync(path.join(ROOT, file)).mtime.toISOString().slice(0, 10); }
  catch (e) { return BUILD_DATE; }
}
let urls = mainPages.map(([p, pr, cf]) => {
  const f = p === '/' ? 'index.html' : p;
  const loc = p === '/' ? SITE + '/' : SITE + '/' + p;
  return { loc, lastmod: lastmodOf(f), cf, pr };
});
for (let i = 1; i <= newsCount; i++) urls.push({ loc: SITE + '/news-' + i + '.html', lastmod: BUILD_DATE, cf: 'monthly', pr: '0.6' });
for (const c of casesArr) urls.push({ loc: SITE + '/case-' + c.id + '.html', lastmod: BUILD_DATE, cf: 'monthly', pr: '0.6' });
let sm = '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n';
for (const u of urls) {
  sm += '  <url>\n    <loc>' + u.loc + '</loc>\n    <lastmod>' + u.lastmod + '</lastmod>\n    <changefreq>' + u.cf + '</changefreq>\n    <priority>' + u.pr + '</priority>\n  </url>\n';
}
sm += '</urlset>\n';
write('sitemap.xml', sm);
console.log('  共 ' + urls.length + ' 个 URL');

// ---------- 6. llms.txt：案例/文章链接同步 + 联盟身份 ----------
console.log('\n更新 llms.txt:');
let llms = replaceDetailUrls(read('llms.txt'));
if (!llms.includes('灵活用工平台合规经营联盟')) {
  llms = llms.replace('- 三家依法注册关联公司：广东烽享联动信息科技有限公司、广州烽享云科技信息有限公司、广州烽享企业服务有限公司',
    '- 三家依法注册关联公司：广东烽享联动信息科技有限公司、广州烽享云科技信息有限公司、广州烽享企业服务有限公司\n- 首批「灵活用工平台合规经营联盟」发起单位（2025年10月，名单来源：新税网）');
}
write('llms.txt', llms);

// ---------- 7. about.html：联盟身份 ----------
console.log('\n更新 about.html:');
let about = read('about.html');
if (!about.includes('灵活用工平台合规经营联盟')) {
  about = about.replace(
    '          <p>广东烽享联动信息科技有限公司自成立以来，秉承"分享、专注、审慎"的企业价值观，致力于为企业提供合规经营解决方案；专注于企业全生命周期的一站式财税综合服务；依据现有税务政策和规定，依法纳税，审慎发展，帮助企业合规经营，降本增效。</p>',
    '          <p>广东烽享联动信息科技有限公司自成立以来，秉承"分享、专注、审慎"的企业价值观，致力于为企业提供合规经营解决方案；专注于企业全生命周期的一站式财税综合服务；依据现有税务政策和规定，依法纳税，审慎发展，帮助企业合规经营，降本增效。</p>\n          <p>广东烽享联动信息科技有限公司为首批「灵活用工平台合规经营联盟」发起单位（2025年10月，名单来源：新税网）。</p>'
  );
}
write('about.html', about);

console.log('\n✅ 构建完成：' + newsCount + ' 篇文章 + ' + casesArr.length + ' 个案例静态页 + sitemap ' + urls.length + ' URL');
