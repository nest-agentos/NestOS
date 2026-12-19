// Identifiers and JSON paths below are schema constants, never request parameters.
function projection(source:string,id:string,column:string,fields:Record<string,string>){
    const name=source+'_navigation';
    const values=(prefix:string)=>[prefix+id,...Object.values(fields).map(expr=>expr.replaceAll('@',prefix+column))].join(',');
    return `CREATE TABLE ${name}(${id} TEXT PRIMARY KEY REFERENCES ${source}(${id}) ON DELETE CASCADE,${Object.keys(fields).join(',')});
        INSERT INTO ${name} SELECT ${values('')} FROM ${source};
        CREATE TRIGGER ${name}_insert AFTER INSERT ON ${source} BEGIN
            INSERT OR REPLACE INTO ${name} VALUES(${values('NEW.')});
        END;
        CREATE TRIGGER ${name}_update AFTER UPDATE OF ${column} ON ${source} BEGIN
            INSERT OR REPLACE INTO ${name} VALUES(${values('NEW.')});
        END;`;
}

const plan={title:"json_extract(@,'$.title')",stages:"json_array_length(@,'$.nodes')"};
const room={
    mode:"json_extract(@,'$.room.lifecycleMode')",purged:"json_extract(@,'$.purged')",
    title:"json_extract(@,'$.room.settings.title')",created_at:"json_extract(@,'$.room.createdAt')",
    updated_at:"json_extract(@,'$.room.updatedAt')",archived_at:"json_extract(@,'$.room.archive.at')",
    expires_at:"json_extract(@,'$.room.archive.expiresAt')",branches:"json_extract(@,'$.room.branches')"
};

export const workflowNavigationSchema=[
    projection('chain_runs','run_id','plan',plan),
    projection('workflow_branch_plans','branch_id','plan',plan),
    projection('workflow_room_documents','room_id','document',room),
    `CREATE INDEX room_navigation_mode ON workflow_room_documents_navigation(mode,purged);
     CREATE INDEX invocation_latest_room ON node_invocations(branch_id,attempt_seq DESC) WHERE room_id IS NOT NULL;
     CREATE INDEX branch_children ON chain_branches(parent_branch_id) WHERE parent_branch_id IS NOT NULL;
     CREATE INDEX workflow_root_order ON chain_runs(created_at DESC,run_id);
     PRAGMA user_version=11;`
].join('\n');
