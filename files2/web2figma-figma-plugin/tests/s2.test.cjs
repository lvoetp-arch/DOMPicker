const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const figma={showUI(){},clientStorage:{getAsync:async()=>null},ui:{postMessage(){}}};
const sandbox=vm.createContext({figma,__html__:'',setTimeout,clearTimeout,console});
vm.runInContext(fs.readFileSync(require('node:path').join(__dirname,'../code.js'),'utf8')+'\n;globalThis.api={newCtx,screensOf,planComponents,componentSignature,categoryOf,arrangeVariants,exposeLabel};',sandbox);
const {newCtx,screensOf,planComponents,componentSignature,categoryOf,arrangeVariants,exposeLabel}=sandbox.api;
function button(id,href,device){return {type:'FRAME',tag:'button',id,name:'Button',width:100,height:40,x:10,y:10,link:{href},children:[{id:id+'t',type:'TEXT',width:40,height:20,x:30,y:10,text:{characters:'Go'}}],hover:{changes:[{id,opacity:.5}]}};}
const a=button('a','https://a.test'),b=button('b','https://a.test'),c=button('c','https://b.test'); b.x=80;
assert.equal(componentSignature(a,'desktop'),componentSignature(b,'desktop'));assert.notEqual(componentSignature(a,'desktop'),componentSignature(c,'desktop'));assert.notEqual(componentSignature(a,'desktop'),componentSignature(b,'mobile'));
const ctx=newCtx({});planComponents([{tree:{children:[a,b,c]},device:'desktop'}],ctx);assert.equal(ctx.componentPlan.get(a),ctx.componentPlan.get(b));assert.ok(!ctx.componentPlan.has(c));
const set={resizeWithoutConstraints(w,h){this.width=w;this.height=h;}},d={width:100,height:40},h={width:120,height:45};arrangeVariants(set,d,h);assert.ok(h.x>d.x+d.width);assert.ok(set.width>=h.x+h.width);assert.ok(set.height>=h.y+h.height);
const t={type:'TEXT',characters:'Go'},comp={children:[t],addComponentProperty(n,kind,value){assert.equal(kind,'TEXT');assert.equal(value,'Go');return 'Label#1';}};exposeLabel(comp,ctx,'Label');assert.equal(t.componentPropertyReferences.characters,'Label#1');
const actual=JSON.parse(fs.readFileSync(process.argv[2],'utf8')); const ac=newCtx({});planComponents(screensOf(actual),ac);assert.ok(ac.stats.sharedGroups>0);const cats={};for(const n of ac.componentPlan.keys())cats[categoryOf(n)]=(cats[categoryOf(n)]||0)+1;console.log('PASS S2 signature, link/device isolation, variant geometry, property mock; actual candidates:',JSON.stringify({groups:ac.stats.sharedGroups,members:ac.stats.sharedCandidates,categories:cats}));
