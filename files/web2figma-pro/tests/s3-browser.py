# Local synthetic browser regression; requires Python playwright + Chromium.
from pathlib import Path
from playwright.sync_api import sync_playwright
import threading, http.server, base64
PNG=base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=')
HTML=b'''<html><body><div style="height:1300px">Top</div><section id="reveal" style="opacity:0; height:200px"><p>Revealed content</p><img width="80" height="80" loading="lazy" src="/pic.png"><div style="width:80px;height:80px;background-image:url(/pic.png)"></div></section><div style="height:500px">End</div><script>new IntersectionObserver(es=>es.forEach(e=>{if(e.isIntersecting)e.target.style.opacity=1})).observe(document.querySelector('#reveal'))</script></body></html>'''
class Handler(http.server.BaseHTTPRequestHandler):
 def do_GET(self):
  self.send_response(200); self.send_header('Content-Type','image/png' if self.path=='/pic.png' else 'text/html'); self.end_headers(); self.wfile.write(PNG if self.path=='/pic.png' else HTML)
server=http.server.ThreadingHTTPServer(('127.0.0.1',0),Handler);threading.Thread(target=server.serve_forever,daemon=True).start()
with sync_playwright() as p:
 b=p.chromium.launch(executable_path='/usr/bin/chromium',args=['--no-sandbox']); page=b.new_page(viewport={'width':900,'height':600});page.set_content(HTML.decode().replace('/pic.png','data:image/png;base64,'+base64.b64encode(PNG).decode()));page.evaluate("""() => {const data=document.querySelector('img').src; const blob=new Blob([Uint8Array.from(atob(data.split(',')[1]),c=>c.charCodeAt(0))],{type:'image/png'});const url=URL.createObjectURL(blob);document.querySelector('img').src=url;document.querySelector('#reveal div').style.backgroundImage='url('+url+')'}""");page.evaluate('window.scrollTo(0,100)');page.add_script_tag(path=str(Path(__file__).resolve().parents[1]/'content.js'));r=page.evaluate('window.__W2F_PRO__.capture({variables:false,polish:false})');
 def walk(n):
  yield n
  for c in n.get('children',[]):yield from walk(c)
 nodes=list(walk(r['tree']));assert any('Revealed content' in n.get('text',{}).get('characters','') for n in nodes);assert r['meta']['preparation']['reachedBottom'];assert page.evaluate('scrollY')==100;assert r['meta']['assets']['embedded']==1;assert sum(f.get('url','').startswith('data:image/png') for n in nodes for f in n.get('fills',[]))>=2;print('PASS scroll reveal, lazy image + background embedding, dedup fetch, scroll restore',r['meta']['preparation'],r['meta']['assets']);b.close()
server.shutdown()
