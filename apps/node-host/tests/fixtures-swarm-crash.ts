import {SqliteRoomWorkflowStore} from '../src/storage/room-workflow-store';
const db=await SqliteRoomWorkflowStore.open(process.argv[2]!,'project');
const plan=JSON.parse(process.argv[3]!);
db.startWorkflow('op_999','run','main',plan,'confirmed');
db.reserveBudget('model-1','run',10);
db.settleBudget('usage-1','model-1',7);
process.send?.('committed');
process.on('message',()=>{});
