const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const figma={showUI(){},clientStorage:{getAsync:async()=>null},ui:{postMessage(){}}};
const sandbox=vm.createContext({figma,__html__:'',setTimeout,clearTimeout,console});
vm.runInContext(fs.readFileSync(require('node:path').join(__dirname,'../code.js'),'utf8')+'\n;globalThis.api={newCtx,screensOf,prepareTokens,planComponents,componentSignature,categoryOf,arrangeVariants,exposeLabel,flexibleButton,inferButtonSizing,exposeTextProperties};',sandbox);
const {newCtx,screensOf,planComponents,componentSignature,categoryOf,arrangeVariants,exposeLabel}=sandbox.api;
function button(id,href,device){return {type:'FRAME',tag:'button',id,name:'Button',width:100,height:40,x:10,y:10,link:{href},children:[{id:id+'t',type:'TEXT',width:40,height:20,x:30,y:10,text:{characters:'Go'}}],hover:{changes:[{id,opacity:.5}]}};}
const a=button('a','https://a.test'),b=button('b','https://a.test'),c=button('c','https://b.test'); b.x=80;
assert.equal(componentSignature(a,'desktop'),componentSignature(b,'desktop'));assert.equal(componentSignature(a,'desktop'),componentSignature(c,'desktop'));assert.equal(componentSignature(a,'desktop'),componentSignature(b,'mobile'));
const ctx=newCtx({});planComponents([{tree:{children:[a,b,c]},device:'desktop'}],ctx);assert.equal(ctx.componentPlan.get(a),ctx.componentPlan.get(b));assert.equal(ctx.componentPlan.get(a),ctx.componentPlan.get(c));
const set={resizeWithoutConstraints(w,h){this.width=w;this.height=h;}},d={width:100,height:40},h={width:120,height:45};arrangeVariants(set,d,h);assert.ok(h.x>d.x+d.width);assert.ok(set.width>=h.x+h.width);assert.ok(set.height>=h.y+h.height);
const t={type:'TEXT',characters:'Go'},comp={children:[t],addComponentProperty(n,kind,value){assert.equal(kind,'TEXT');assert.equal(value,'Go');return 'Label#1';}};exposeLabel(comp,ctx,'Label');assert.equal(t.componentPropertyReferences.characters,'Label#1');
const actual=JSON.parse(fs.readFileSync(process.argv[2],'utf8')); const ac=newCtx({});sandbox.api.prepareTokens(actual,screensOf(actual),ac);planComponents(screensOf(actual),ac);assert.ok(ac.stats.sharedGroups>0);const cats={};for(const n of ac.componentPlan.keys())cats[categoryOf(n)]=(cats[categoryOf(n)]||0)+1;console.log('PASS S2 signature, root link/device independence, variant geometry, property mock; actual candidates:',JSON.stringify({groups:ac.stats.sharedGroups,members:ac.stats.sharedCandidates,categories:cats}));

const api=sandbox.api;
const x=button('x','https://a.test'),y=button('y','https://b.test');
for(const z of [x,y]) { z.autoLayout={mode:'HORIZONTAL',primaryAxisAlign:'CENTER',counterAxisAlign:'CENTER',padding:{left:30,right:30,top:10,bottom:10}}; }
y.width=180;y.children[0].x=70;y.children[0].text.characters='Other';
assert.ok(api.flexibleButton(x));assert.equal(api.componentSignature(x,'desktop'),api.componentSignature(y,'mobile'));assert.equal(api.inferButtonSizing(x).width,'HUG');assert.equal(api.inferButtonSizing(y).width,'FIXED');
assert.equal(api.categoryOf({...x,tag:'a',fills:[{type:'SOLID'}]}),'01 / Buttons');
const v1={children:[{type:'TEXT',characters:'01'},{type:'TEXT',characters:'Title'}]},v2={children:[{type:'TEXT',characters:'01'},{type:'TEXT',characters:'Title'}]};let count=0;api.exposeTextProperties({addComponentProperty(n,k,v){return n+'#'+(++count);}},[v1,v2],ctx,{});assert.equal(count,2);assert.equal(v1.children[1].componentPropertyReferences.characters,v2.children[1].componentPropertyReferences.characters);console.log('PASS responsive button signature, conservative Hug inference, semantic category, multiple shared text properties');
