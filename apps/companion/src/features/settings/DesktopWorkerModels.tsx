import {useEffect,useState} from 'react';
import {Button,Card,ChoiceGroup,Text,TextField} from '@pi-lead-child/components';
import {useMessages} from '@/i18n';
import {desktopGateway,type MacChoice,type MacCatalog} from './WorkerSettings';
import {sshMessages} from './ssh.messages';

export function DesktopWorkerModels(){
  const m=useMessages(sshMessages);
  const bridge=desktopGateway();
  const [catalog,setCatalog]=useState<MacCatalog>();
  const [choice,setChoice]=useState<MacChoice>({source:'local',model:''});
  const [filter,setFilter]=useState('');
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState('');
  useEffect(()=>{
    let live=true;
    void bridge?.models?.().then(data=>{
      if(live&&data){setCatalog(data);setChoice(data.selected);}
    }).catch(()=>{if(live)setMessage(m.error);});
    return ()=>{live=false;};
  },[bridge,m.error]);
  if(!bridge?.models||!bridge.selectModel)return null;
  const current=catalog?.selected;
  const list=catalog?.[choice.source]??[];
  const options=list.filter(id=>id.toLowerCase().includes(filter.trim().toLowerCase())).map(id=>({id,label:id}));
  async function save(){
    setBusy(true);setMessage('');
    try{
      const result=await bridge?.selectModel?.(choice.source,choice.model);
      if(result&&'selected' in result){
        setCatalog(result);setChoice(result.selected);setMessage(m.macSaved);
      }else setMessage(result?.error==='busy'?m.busy:m.error);
    }catch{setMessage(m.error);}
    finally{setBusy(false);}
  }
  return <Card p="page-card" rounded="xl" gap="card-row">
    <Text size="card-title" weight="bold">{m.macTitle}</Text>
    <Text size="note" tone="secondary">{m.macHint}</Text>
    {current?<>
      <Text size="body">{[m.macCurrent,current.source==='local'?m.macName:m.macRemote,current.model].join(' · ')}</Text>
      <ChoiceGroup variant="radio" value={choice.source} disabled={busy} accessibilityLabel={m.macTitle}
        options={[{id:'local',label:m.macName},{id:'gateway',label:m.macRemote}]}
        onSelect={source=>{if(source!=='local'&&source!=='gateway')return;setMessage('');setFilter('');setChoice(source===current.source?current:{source,model:''});}}/>
      {list.length>8?<TextField value={filter} onChangeText={setFilter} placeholder={m.macFilter} autoCapitalize="none" autoCorrect={false}/>:null}
      {options.length?<ChoiceGroup variant="cards" options={options} accessibilityLabel={m.macCurrent} value={choice.model}
        disabled={busy} onSelect={model=>{setChoice({...choice,model});setMessage('');}}/>:<Text size="note">{m.macEmpty}</Text>}
      <Button label={busy?m.macSaving:m.macApply} disabled={busy||!options.some(o=>o.id===choice.model)||
        (choice.model===current.model&&choice.source===current.source)} onPress={()=>void save()}/>
    </>:null}
    {message?<Text size="note" tone={message===m.macSaved?'secondary':'warning-dark'}>{message}</Text>:null}
  </Card>;
}
