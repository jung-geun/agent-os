import {useState,type ReactNode} from 'react';

/** Do not start provider reporting requests for a closed panel. */
export function ProviderReportDisclosure({title,children}:{title:string;children:ReactNode}){
 const [opened,setOpened]=useState(false);
 return <details className="provider-advanced" onToggle={event=>setOpened(event.currentTarget.open)}><summary>{title}</summary>{opened&&children}</details>;
}
