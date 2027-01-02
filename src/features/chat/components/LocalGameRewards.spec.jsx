import React,{StrictMode} from 'react';
import { act,cleanup,fireEvent,render,screen } from '@testing-library/react';
import { afterEach,beforeEach,expect,it,vi } from 'vitest';
import { SocialProvider } from '../../../context/SocialContext';
import { LanguageProvider } from '../../../context/LanguageContext';
import RockPaperScissors from './RockPaperScissors';
import NumberGuessGame from './NumberGuessGame';
import TriviaQuiz from './TriviaQuiz';
import IdiomChainGame from './IdiomChainGame';
vi.mock('../../../utils/randomUtils',()=>({secureRandomInt:()=>0}));
vi.mock('../../../data/localGameContent',()=>({getLocalQuizQuestions:()=>[{q:'Synthetic?',question:'Synthetic?',options:['Correct','Other'],correct:0,explanation:'Fixture'}],findNextIdiom:()=> '意气风发',getIdiomMeaning:()=> 'Fixture',isKnownIdiom:()=>true}));
const key='chat-buddy-social';const today='2026-12-16';
const original=()=>({points:80,streakDays:0,lastCheckIn:null,checkIns:[],achievements:[],gifts:[],intimacy:{},dailyTasks:{date:today,completed:[],progress:{}},retained:'unchanged'});
const view=component=>render(<StrictMode><LanguageProvider><SocialProvider>{component}</SocialProvider></LanguageProvider></StrictMode>);
const read=()=>JSON.parse(localStorage.getItem(key));
beforeEach(()=>{vi.useFakeTimers();vi.setSystemTime(new Date(today+'T12:00:00Z'));const map=new Map();vi.stubGlobal('localStorage',{getItem:k=>map.get(k)??null,setItem:(k,v)=>map.set(k,String(v))});localStorage.setItem('chat-buddy-lang','"en"');localStorage.setItem(key,JSON.stringify(original()));});
afterEach(()=>{cleanup();vi.restoreAllMocks();vi.useRealTimers();vi.unstubAllGlobals();});

it('RPS a refused reward writes neither round points nor the daily task and never advertises a credit',async()=>{
    vi.spyOn(Math,'random').mockReturnValue(.9);const raw=localStorage.getItem(key);const writes=vi.spyOn(localStorage,'setItem').mockImplementationOnce(()=>{throw new DOMException('quota','QuotaExceededError');});
    view(<RockPaperScissors aiName="Fixture" onClose={()=>{}}/>);
    fireEvent.click(screen.getByRole('button',{name:'✊',exact:true}));
    for(let i=0;i<3;i++)await act(async()=>vi.advanceTimersByTimeAsync(500));
    expect(localStorage.getItem(key)).toBe(raw);expect(writes).toHaveBeenCalledTimes(1);expect(screen.getByRole('alert')).toHaveTextContent(/reward was not saved/);
});
it('number guess one terminal action credits game and daily reward once even for same-batch duplicate submits',async()=>{
    const result=vi.fn();view(<NumberGuessGame aiName="Fixture" onClose={()=>{}} onResult={result}/>);
    const input=screen.getByRole('spinbutton');fireEvent.change(input,{target:{value:'1'}});const form=input.closest('form');
    await act(async()=>{fireEvent.submit(form);fireEvent.submit(form);});
    expect(read().points).toBe(140);expect(read().dailyTasks.completed).toEqual(['task_game']);expect(result).toHaveBeenCalledOnce();
});
it('trivia same-batch terminal Next credits the one answer and daily task exactly once',async()=>{
    view(<TriviaQuiz aiName="Fixture" onClose={()=>{}}/>);fireEvent.click(screen.getByRole('button',{name:/General Knowledge/}));
    fireEvent.click(screen.getByRole('button',{name:/Correct/}));const next=screen.getByRole('button',{name:/See Results|Next Question/});
    await act(async()=>{fireEvent.click(next);fireEvent.click(next);});
    expect(read().points).toBe(116);expect(read().dailyTasks.completed).toEqual(['task_game']);
});
it('idiom same-batch duplicate Submit cannot give two credits for one accepted turn',async()=>{
    view(<IdiomChainGame aiName="Fixture" onClose={()=>{}}/>);const input=screen.getByRole('textbox');fireEvent.change(input,{target:{value:'一心一意'}});const form=input.closest('form');
    if(form)await act(async()=>{fireEvent.submit(form);fireEvent.submit(form);});
    else{const button=screen.getByRole('button',{name:/send|提交/i});await act(async()=>{fireEvent.click(button);fireEvent.click(button);});}
    expect(read().points).toBe(85);expect(read().dailyTasks.completed).toEqual([]);
});
