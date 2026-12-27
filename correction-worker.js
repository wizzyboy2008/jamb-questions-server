import crypto from 'node:crypto';

const hash = value => crypto.createHash('sha256').update(String(value)).digest('hex');
const key = value => String(value ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const novelPattern = /\bwounds?\s*(?:to|2)\s*wings\b/i;
const headers = token => ({Authorization:`Bearer ${token}`,Accept:'application/vnd.github+json','User-Agent':'Flexi-Correction-Worker','X-GitHub-Api-Version':'2022-11-28'});
const encodePath = path => path.split('/').map(encodeURIComponent).join('/');
const signature = q => hash(JSON.stringify([q.id,q._id,q.questionId,q.question_id,q.questionNumber,q.question_number,q.number,q.text,q.question,q.questionText,q.body,q.options,q.option,q.answers,q.choices,q.passage,q.comprehension,q.instruction,q.section,q.subject,q.subjectName,q.subject_name,q.year,q.examYear,q.exam_year,q.exam,q.examType]));
const isNovel = q => novelPattern.test(JSON.stringify([q.section,q.topic,q.topicName,q.subtopic,q.subTopic,q.novel,q.novelSlug,q.novel_slug,q.title,q.tags,q.metadata?.topic,q.metadata?.novel,q.metadata?.novelSlug,q.metadata?.novel_slug,q.metadata?.tags,q.meta?.topic,q.meta?.novel,q.meta?.tags]));
function rowsOf(data) {
  if (Array.isArray(data)) return data;
  for (const k of ['questions','data','items']) if (Array.isArray(data?.[k])) return data[k];
  throw new Error('Unsupported question bank structure: expected an array or questions/data/items array');
}
function groupOf(q) {
  const m=q.metadata||q.meta||{};
  const subject=key(q.subject??q.subjectName??q.subject_name??q.subjectSlug??q.course??m.subject);
  const year=String(q.year??q.examYear??q.exam_year??q.yearOfExam??q.year_of_exam??m.year??'').trim();
  return subject&&/^\d{4}$/.test(year)?{subject,year}:null;
}
function compareGroups(a,b){return a.subject.localeCompare(b.subject)||Number(a.year)-Number(b.year);}
function compareRows(a,b){const x=Number(a.questionNumber??a.question_number??a.number??a.id),y=Number(b.questionNumber??b.question_number??b.number??b.id);return Number.isFinite(x)&&Number.isFinite(y)?x-y:0;}
function bankPathFromUrl(sourceUrl,owner,repo){
  if(!sourceUrl) throw new Error('Set CORRECTION_BANK_PATH or STARHUB_DATA_URL');
  const u=new URL(sourceUrl),parts=u.pathname.split('/').filter(Boolean);
  if(u.hostname==='raw.githubusercontent.com'&&parts[0]===owner&&parts[1]===repo&&parts.length>=4)return decodeURIComponent(parts.slice(3).join('/'));
  if(u.hostname==='github.com'&&parts[0]===owner&&parts[1]===repo&&['blob','raw'].includes(parts[2])&&parts.length>=5)return decodeURIComponent(parts.slice(4).join('/'));
  throw new Error('Cannot infer GitHub bank path; set CORRECTION_BANK_PATH explicitly');
}
function setAnswer(q,answer){q.correctAnswer=answer;for(const k of ['correct_answer','answer','answerKey'])if(Object.hasOwn(q,k))q[k]=answer;}
function setExplanation(q,explanation){q.explanation=explanation;if(Object.hasOwn(q,'solution'))q.solution=explanation;}
function matches(options,answer){return options.some(o=>key(o.label)===key(answer));}
function initialState(){return {version:2,groups:{},pending:{},correctedQuestions:0};}

export function startCorrectionWorker({explain,normalize,optionsOf,imageOf,sourceUrl}) {
  if(process.env.CORRECTION_WORKER_ENABLED!=='true') return;
  const token=process.env.GITHUB_TOKEN;
  const owner=process.env.CORRECTION_GITHUB_OWNER||'flexisystems2000';
  const repo=process.env.CORRECTION_GITHUB_REPO||'StarHub-WAEC-Mock';
  const branch=process.env.CORRECTION_GITHUB_BRANCH||'main';
  const path=process.env.CORRECTION_BANK_PATH||bankPathFromUrl(sourceUrl,owner,repo);
  const statePath=process.env.CORRECTION_STATE_PATH||'.ai-correction-state/progress.json';
  const interval=Math.max(60000,Number(process.env.CORRECTION_INTERVAL_MS)||300000);
  const api=`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  if(!token) throw new Error('Correction worker requires GITHUB_TOKEN');
  if(path===statePath) throw new Error('Question bank and progress paths must be different');
  if(typeof explain!=='function'||typeof normalize!=='function'||typeof optionsOf!=='function'||typeof imageOf!=='function') throw new Error('Correction worker requires explain, normalize, optionsOf and imageOf');

  async function request(url,options={}){
    const r=await fetch(url,{...options,headers:{...headers(token),...options.headers}});
    if(!r.ok){const body=await r.text();const e=new Error(`GitHub ${options.method||'GET'} ${url}: ${r.status} ${body.slice(0,600)}`);e.status=r.status;throw e;}
    return r;
  }
  async function json(url,options={}){return (await request(url,options)).json();}
  async function post(endpoint,body){return json(api+endpoint,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});}
  async function snapshot(){
    const ref=await json(`${api}/git/ref/heads/${encodePath(branch)}`);
    const commit=await json(`${api}/git/commits/${ref.object.sha}`);
    return {commit:ref.object.sha,tree:commit.tree.sha};
  }
  async function get(file,commit){
    const url=`${api}/contents/${encodePath(file)}?ref=${encodeURIComponent(commit)}`;
    let r;
    try{r=await request(url);}catch(e){if(e.status===404)return null;throw e;}
    const meta=await r.json();
    if(meta.type!=='file'||!meta.sha)throw new Error(`Not a GitHub file: ${file}`);
    let content;
    if(meta.encoding==='base64'&&meta.content){content=Buffer.from(meta.content.replace(/\s/g,''),'base64');}
    else if(meta.download_url){
      const raw=await fetch(meta.download_url,{headers:{Authorization:`Bearer ${token}`,'User-Agent':'Flexi-Correction-Worker'},cache:'no-store'});
      if(!raw.ok)throw new Error(`GitHub raw read ${file}: ${raw.status}`);
      content=Buffer.from(await raw.arrayBuffer());
    }else{
      const raw=await request(url,{headers:{Accept:'application/vnd.github.raw+json'}});
      content=Buffer.from(await raw.arrayBuffer());
    }
    if(!content.length)throw new Error(`GitHub returned empty content for ${file} (${meta.size} bytes)`);
    if(Number.isFinite(meta.size)&&content.length!==meta.size)throw new Error(`Incomplete GitHub download for ${file}: ${content.length}/${meta.size} bytes`);
    try{return {sha:meta.sha,data:JSON.parse(content.toString('utf8'))};}catch(e){throw new Error(`Invalid JSON in ${file}: ${e.message}`);}
  }
  async function blob(data){const content=Buffer.from(JSON.stringify(data,null,2)+'\n');const result=await post('/git/blobs',{content:content.toString('base64'),encoding:'base64'});return result.sha;}
  async function save(base,bank,state,changed,message){
    const entries=[];
    if(changed)entries.push({path,mode:'100644',type:'blob',sha:await blob(bank)});
    entries.push({path:statePath,mode:'100644',type:'blob',sha:await blob(state)});
    const tree=await post('/git/trees',{base_tree:base.tree,tree:entries});
    const commit=await post('/git/commits',{message,tree:tree.sha,parents:[base.commit]});
    await json(`${api}/git/refs/heads/${encodePath(branch)}`,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({sha:commit.sha,force:false})});
  }
  async function cycle(){
    const base=await snapshot();
    const [bankFile,stateFile]=await Promise.all([get(path,base.commit),get(statePath,base.commit)]);
    if(!bankFile)throw new Error(`Question bank not found: ${path}`);
    const rows=rowsOf(bankFile.data);
    const state=stateFile?.data?.version===2?stateFile.data:initialState();
    state.groups||={};state.pending||={};state.correctedQuestions||=0;
    const groups=new Map();let excluded=0,ungrouped=0;
    for(const q of rows){
      if(!q||typeof q!=='object')continue;
      if(isNovel(q)){excluded++;continue;}
      const g=groupOf(q);if(!g){ungrouped++;continue;}
      const id=JSON.stringify([g.subject,g.year]);
      if(!groups.has(id))groups.set(id,{...g,rows:[]});
      groups.get(id).rows.push(q);
    }
    const ordered=[...groups.entries()].sort((a,b)=>compareGroups(a[1],b[1]));
    let chosen;
    for(const [id,g] of ordered){
      g.rows.sort(compareRows);
      g.ids=g.rows.map((q,i)=>String(q.id??q._id??q.questionId??q.question_id??q.questionNumber??q.question_number??q.number??i));
      if(new Set(g.ids).size!==g.ids.length)throw new Error(`Duplicate question identifiers in ${g.subject} ${g.year}`);
      const done=state.groups[id]?.done||{};
      if(g.ids.some((v,i)=>done[v]!==signature(g.rows[i]))){chosen={id,g};break;}
    }
    if(!chosen){console.log(`[Correction worker] All eligible subject-years completed; ${excluded} Wounds to Wings questions excluded; ${ungrouped} missing subject/year`);return;}
    const {id,g}=chosen,gs=state.groups[id]||{done:{},corrected:0};
    gs.done||={};gs.corrected||=0;state.groups[id]=gs;
    state.currentSubject=g.subject;state.currentYear=Number(g.year);
    const batch=g.rows.map((q,i)=>({q,id:g.ids[i],index:i})).filter(x=>gs.done[x.id]!==signature(x.q)).slice(0,10);
    let changed=0,processed=0;
    for(const {q,id:qid,index} of batch){
      const n=normalize(q,index,'StarHub');
      const options=optionsOf(n.options??q.options);
      const img=imageOf(q);
      const question=String(n.question??q.text??q.question??'').trim();
      const pendingKey=`${id}:${qid}`;
      if(img||q.hasImage||options.length<2||!question){
        state.pending[pendingKey]={subject:g.subject,year:g.year,questionId:qid,reason:img||q.hasImage?'image_requires_vision':'invalid_question'};
      }else{
        let out;
        try{out=await explain({question,options,passage:n.passage??q.passage??'',instruction:n.instruction??q.instruction??'',subject:g.subject});}
        catch(e){console.error('[Correction worker] AI failed; retrying from this question next cycle:',e.message);break;}
        const confidence=Number(out?.confidence);
        const valid=matches(options,out?.answer);
        if(!valid||out?.reviewReason||!Number.isFinite(confidence)||confidence<0.9||typeof out?.explanation!=='string'||!out.explanation.trim()){
          state.pending[pendingKey]={subject:g.subject,year:g.year,questionId:qid,reason:out?.reviewReason||'low_confidence_or_invalid_answer',candidateAnswer:out?.answer??null,confidence:Number.isFinite(confidence)?confidence:null};
        }else{
          const answer=options.find(o=>key(o.label)===key(out.answer)).label;
          const explanation=out.explanation.trim();
          const oldAnswer=n.correctAnswer??q.correctAnswer;
          const oldExplanation=String(n.explanation??q.explanation??'').trim();
          if(String(oldAnswer??'')!==String(answer)||oldExplanation!==explanation||String(q.correctAnswer??'')!==String(answer)||String(q.explanation??'').trim()!==explanation){
            setAnswer(q,answer);setExplanation(q,explanation);changed++;gs.corrected++;state.correctedQuestions++;
          }
          delete state.pending[pendingKey];
        }
      }
      gs.done[qid]=signature(q);processed++;
    }
    if(!processed)return;
    gs.completed=g.ids.every((qid,i)=>gs.done[qid]===signature(g.rows[i]));
    gs.lastCompletedQuestion=g.ids.filter((qid,i)=>gs.done[qid]===signature(g.rows[i])).length;
    gs.totalQuestions=g.ids.length;gs.updatedAt=state.updatedAt=new Date().toISOString();
    await save(base,bankFile.data,state,changed,`AI correction: ${g.subject} ${g.year} (${processed} questions)`);
    console.log(`[Correction worker] ${g.subject} ${g.year}: ${gs.lastCompletedQuestion}/${g.ids.length}, ${changed} updated, ${Object.keys(state.pending).length} pending review`);
  }
  let running=false;
  async function tick(){if(running)return;running=true;try{await cycle();}catch(e){console.error('[Correction worker]',e.message);}finally{running=false;}}
  console.log(`[Correction worker] Started: ${owner}/${repo}, branch=${branch}, bank=${path}, batch=10, interval=${interval}ms`);
  tick();const timer=setInterval(tick,interval);timer.unref?.();return {stop:()=>clearInterval(timer)};
}
