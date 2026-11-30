const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const collections=[], variables=[], styles=[];
const figma={showUI(){},clientStorage:{getAsync:async()=>null},ui:{postMessage(){}},variables:{
 getLocalVariableCollectionsAsync:async()=>collections,
 createVariableCollection(name){const c={name,id:'c'+collections.length,modes:[{modeId:'m'}]}; collections.push(c);return c;},
 createVariable(name,collection,resolvedType){const v={name,collection,resolvedType,setValueForMode(m,value){this.value=value;}};variables.push(v);return v;},
 setBoundVariableForPaint(p,field,v){return {...p,boundVariables:{[field]:v.name}};},
 setBoundVariableForEffect(p,field,v){return {...p,boundVariables:{[field]:v.name}};}
},createTextStyle(){const s={id:'s'+styles.length};styles.push(s);return s;}};
const sandbox=vm.createContext({figma,__html__:'',setTimeout,clearTimeout,console});
vm.runInContext(fs.readFileSync(path.join(__dirname,'../code.js'),'utf8')+'\n;globalThis.api={prepareTokens,screensOf,newCtx,createVariables,bindPaint,bindNumbers,applyTextStyle,toEffects};',sandbox);
const {prepareTokens,screensOf,newCtx,createVariables,bindPaint,bindNumbers,applyTextStyle,toEffects}=sandbox.api;
const plain=o=>JSON.parse(JSON.stringify(o));
function strip(o){return JSON.stringify(o,(k,v)=>k==='boundVariableName'||k==='boundVariableNames'?undefined:v);}
const rgb={r:1,g:0.5,b:0};
function solid(opacity=1, name){return {type:'SOLID',color:{...rgb},opacity,...(name?{boundVariableName:name}:{})};}
const text={fontFamily:'Inter',fontSize:14,fontWeight:400,fontStyle:'normal',lineHeight:{unit:'PIXELS',value:20}};
const frame=(fills,children=[])=>({type:'FRAME',fills,children,cornerRadius:8,autoLayout:{mode:'VERTICAL',itemSpacing:8,padding:{top:8,bottom:8,left:8,right:8}}});
(async()=>{
 const input={variables:{'--wrong':{name:'--wrong',type:'COLOR',value:{r:0,g:0,b:0,a:1}}},pages:[{tree:frame([solid(1,'--wrong'),solid(.5)], [{type:'TEXT',text:{...text},fills:[solid()]},{type:'TEXT',text:{...text},fills:[solid(.5)]}])},{tree:frame([solid()], [{type:'TEXT',text:{...text},fills:[solid()]}])}]};
 const ctx=newCtx({}); const before=strip(input); const tokens=prepareTokens(input,screensOf(input),ctx); assert.equal(strip(input),before,'visual source data unchanged');
 const a=input.pages[0].tree,b=input.pages[1].tree;
 assert.equal(a.fills[0].boundVariableName,b.fills[0].boundVariableName); assert.notEqual(a.fills[0].boundVariableName,'--wrong'); assert.notEqual(a.fills[0].boundVariableName,a.fills[1].boundVariableName);
 assert.equal(a.boundVariableNames.cornerRadius,b.boundVariableNames.cornerRadius); assert.notEqual(a.boundVariableNames.cornerRadius,a.boundVariableNames.itemSpacing);
 await createVariables({variables:tokens},ctx); assert.equal(ctx.stats.inferredColors,2); assert.equal(ctx.stats.inferredNumbers,2);
 const bound=bindPaint({type:'SOLID',color:rgb,opacity:.5},a.fills[1].boundVariableName,ctx); assert.equal(bound.opacity,1); assert.equal(ctx.vars.get(a.fills[1].boundVariableName).value.a,.5);
 const fields=[];bindNumbers({layoutMode:'VERTICAL',setBoundVariable(f,v){fields.push([f,v.name]);}},a,ctx);assert.equal(fields.length,9);
 const mk=()=>({fontName:{family:'Inter',style:'Regular'},fontSize:14,lineHeight:{unit:'PIXELS',value:20},letterSpacing:{unit:'PIXELS',value:0},textCase:'ORIGINAL',textDecoration:'NONE',async setTextStyleIdAsync(id){this.style=id;}});
 const t1=mk(),t2=mk();await applyTextStyle(t1,text,{},ctx);await applyTextStyle(t2,text,{},ctx);assert.equal(t1.style,t2.style);assert.equal(ctx.stats.textStylesCreated,1);
 const ctx2=newCtx({});await createVariables({variables:tokens},ctx2);assert.notEqual(ctx.tokenNamespace,ctx2.tokenNamespace);assert.equal(ctx2.stats.variablesUpdated,0);
 const actual=JSON.parse(fs.readFileSync(process.argv[2],'utf8')); const raw=strip(actual), ac=newCtx({});const at=prepareTokens(actual,screensOf(actual),ac);assert.equal(strip(actual),raw);
 const counts={screens:screensOf(actual).length,colors:0,numbers:0,textStyleCandidates:0,colorReferences:0,numberReferences:0};
 for(const v of Object.values(at))if(v.inferred)counts[v.type==='COLOR'?'colors':'numbers']++;
 for(const v of ac.textStyleCounts.values())if(v>=2)counts.textStyleCandidates++;
 JSON.stringify(actual,(k,v)=>{if(k==='boundVariableName'&&at[v]&&at[v].type==='COLOR')counts.colorReferences++;if(k==='boundVariableNames')counts.numberReferences+=Object.keys(v).length;return v;});
 assert.equal(counts.screens,15);assert.ok(counts.colors>0&&counts.colorReferences>0&&counts.numbers>0);console.log('PASS synthetic + actual JSON; token candidates:',JSON.stringify(counts));
})().catch(e=>{console.error(e);process.exitCode=1;});
