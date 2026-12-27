import crypto from 'node:crypto';

const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const wait = ms => new Promise(r => setTimeout(r, ms));
const key = s => String(s ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
const novel = q => /wounds?\s*(?:to|2)\s*wings/i.test(JSON.stringify([q.section,q.topic,q.subtopic,q.novel,q.novelSlug,q.metadata?.topic,q.metadata?.novel,q.metadata?.novelSlug,q.metadata?.tags,q.tags]));
const signature = q => sha(JSON.stringify([q.id,q.questionNumber,q.text,q.question,q.options,q.passage,q.instruction,q.subject,q.year,q.exam,q.examType]));
function rowsOf(data) {
  if(Array.isArray(data)) return data;
  for(const k of ['questions','data','items']) if(Array.isArray(data?.[k])) return data[k];
  throw Error('Unsupported question bank structure');
}
function groupOf(q) {
  const subject = key(q.subject ?? q.subjectName ?? q.subject_name ?? q.subjectSlug ?? q.course ?? q.metadata?.subject);
  const year = String(q.year ?? q.examYear ?? q.exam_year ?? q.yearOfExam ?? q.year_of_exam ?? q.metadata?.year ?? '').trim();
  return subject && /^\d{4}$/.test(year) ? {subject,year} : null;
}
function order(a,b) { return a.subject.localeCompare(b.subject) || Number(a.year)-Number(b.year); }

export function startCorrectionWorker({explain,normalize,optionsOf,imageOf,sourceUrl}) {
  if(process.env.CORRECTION_WORKER_ENABLED !== 'true') return;
  const token=process.env.GITHUB_TOKEN, owner=process.env.CORRECTION_GITHUB_OWNER||'flexisystems2000',
    repo=process.env.CORRECTION_GITHUB_REPO||'StarHub-WAEC-Mock',
    branch=process.env.CORRECTION_GITHUB_BRANCH||'main',
    path=process.env.CORRECTION_BANK_PATH||new URL(sourceUrl).pathname.split('/').slice(3).join('/'),
    statePath=process.env.CORRECTION_STATE_PATH||'.ai-correction-state/progress.json',
    interval=Math.max(60000,Number(process.env.CORRECTION_INTERVAL_MS)||300000),
    api=`https://api.github.com/repos/${owner}/${repo}/contents/`;
  if(!token) throw Error('Correction worker requires GITHUB_TOKEN');
  async function get(file) {
    const r=await fetch(api+file.split('/').map(encodeURIComponent).join('/')+'?ref='+encodeURIComponent(branch),{headers:{Authorization:`Bearer ${token}`,Accept:'application/vnd.github+json','User-Agent':'Flexi-Correction-Worker'}});
    if(r.status===404) return null;
    if(!r.ok) throw Error(`GitHub read ${file}: ${r.status}`);
    const d=await r.json();
    return {sha:d.sha,data:JSON.parse(Buffer.from(d.content.replace(/\s/g,''),'base64').toString())};
  }
  async function put(file,data,oldSha,message) {
    const r=await fetch(api+file.split('/').map(encodeURIComponent).join('/'),{method:'PUT',headers:{Authorization:`Bearer ${token}`,Accept:'application/vnd.github+json','Content-Type':'application/json','User-Agent':'Flexi-Correction-Worker'},body:JSON.stringify({message,branch,sha:oldSha||undefined,content:Buffer.from(JSON.stringify(data,null,2)+'\n').toString('base64')})});
    if(!r.ok) throw Error(`GitHub write ${file}: ${r.status} ${await r.text()}`);
  }
  async function cycle() {
    const [bankFile,stateFile]=await Promise.all([get(path),get(statePath)]);
    if(!bankFile) throw Error(`Question bank not found: ${path}`);
    const rows=rowsOf(bankFile.data);
    const state=stateFile?.data?.version===2 ? stateFile.data : {version:2,groups:{},pending:{},correctedQuestions:0};
    const groups=new Map();
    for(const q of rows) {
      if(novel(q)) continue;
      const g=groupOf(q); if(!g) continue;
      const id=JSON.stringify([g.subject,g.year]);
      if(!groups.has(id)) groups.set(id,{...g,rows:[]});
      groups.get(id).rows.push(q);
    }
    const ordered=[...groups.entries()].sort((a,b)=>order(a[1],b[1]));
    let chosen;
    for(const [id,g] of ordered) {
      g.rows.sort((a,b)=>Number(a.questionNumber??a.number??a.id)-Number(b.questionNumber??b.number??b.id));
      const ids=g.rows.map((q,i)=>String(q.id??`${q.questionNumber??q.question_number??q.number??i}`));
      if(new Set(ids).size!==ids.length) throw Error(`Duplicate question identifiers in ${g.subject} ${g.year}`);
      g.ids=ids;
      const done=state.groups[id]?.done||{};
      if(ids.some((v,i)=>done[v]!==signature(g.rows[i]))) { chosen={id,g}; break; }
    }
    if(!chosen) { console.log('[Correction worker] All eligible subject-years completed'); return; }
    const {id,g}=chosen, gs=state.groups[id]||{done:{},corrected:0};
    state.groups[id]=gs;
    state.currentSubject=g.subject; state.currentYear=Number(g.year);
    const batch=g.rows.map((q,i)=>({q,id:g.ids[i]})).filter(x=>gs.done[x.id]!==signature(x.q)).slice(0,10);
    let changed=0,processed=0;
    for(const {q,id:qid} of batch) {
      const n=normalize(q,0,'StarHub');
      const options=n.options;
      const img=imageOf(q);
      if(img||q.hasImage||options.length<2||!String(n.question??q.text??q.question??'').trim()) {
        state.pending[`${id}:${qid}`]={subject:g.subject,year:g.year,questionId:qid,reason:img||q.hasImage?'image_requires_vision':'invalid_question'};
      } else {
        let out;
        try { out=await explain({question:n.question??q.text??q.question,options,passage:n.passage??q.passage??'',instruction:n.instruction??q.instruction??'',subject:g.subject}); }
        catch(e) { console.error('[Correction worker] AI failed; retrying batch next cycle:',e.message); break; }
        const valid=options.some(o=>key(o.label)===key(out.answer));
        if(!valid||out.reviewReason||out.confidence<0.9||!out.explanation) {
          state.pending[`${id}:${qid}`]={subject:g.subject,year:g.year,questionId:qid,reason:out.reviewReason||'low_confidence_or_invalid_answer',candidateAnswer:out.answer,confidence:out.confidence};
        } else {
          if(q.correctAnswer!==out.answer||q.explanation!==out.explanation) {
            q.correctAnswer=out.answer; q.explanation=out.explanation; changed++; gs.corrected++; state.correctedQuestions++;
          }
          delete state.pending[`${id}:${qid}`];
        }
      }
      gs.done[qid]=signature(q); processed++;
    }
    gs.completed=g.ids.every((qid,i)=>gs.done[qid]===signature(g.rows[i]));
    gs.lastCompletedQuestion=gs.completed?g.ids.length:g.rows.findIndex((q,i)=>gs.done[g.ids[i]]!==signature(q));
    gs.totalQuestions=g.ids.length;
    gs.updatedAt=state.updatedAt=new Date().toISOString();
    if(changed) await put(path,bankFile.data,bankFile.sha,`AI correction: ${g.subject} ${g.year} (${processed} questions)`);
    if(processed) await put(statePath,state,stateFile?.sha,`Save AI correction progress: ${g.subject} ${g.year}`);
    console.log(`[Correction worker] ${g.subject} ${g.year}: ${gs.lastCompletedQuestion}/${g.ids.length}, ${changed} updated`);
  }
  let running=false;
  async function tick(){if(running)return;running=true;try{await cycle();}catch(e){console.error('[Correction worker]',e);}finally{running=false;}}
  tick(); setInterval(tick,interval);
}
