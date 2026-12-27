import { createHash } from "node:crypto";
const replacements: Record<string, [string, string]> = {
  "scripts/mcp-sync.mjs": [
    "59ff3bf16b90387717b1b409a5181b0a612a602e5288e01737c96987633b3440",
    `import { pilotMcp } from "auto-ai-setup"
import { fileURLToPath } from "node:url"
const args = ["--path",fileURLToPath(new URL("../",import.meta.url)),...process.argv.slice(2)]
const result = await pilotMcp(args)
console.log(JSON.stringify(result))
if(args.includes("--check") && result.status==="pending") process.exitCode=1
`,
  ],
  "scripts/ai.mjs": [
    "258022b1e33d0237c7d0bba0494f96f0fcd0cd1deb0943690c8bbe449a2b8168",
    `import {pilotMcp,pilotTools} from "auto-ai-setup"
import {fileURLToPath} from "node:url"
const root=fileURLToPath(new URL("../",import.meta.url))
const [action,...args]=process.argv.slice(2)
const soft=args.includes("--soft")
if(!soft){
 const report=pilotTools(root,action,args)
 console.log(JSON.stringify(report))
 if(report.status==="pending")process.exitCode=1
 if(["check","setup"].includes(action)){
 const plan=await pilotMcp(["--path",root,"--check"])
 console.log(JSON.stringify(plan))
 if(plan.status==="pending")process.exitCode=1
 }
}
`,
  ],
  "scripts/skills.mjs": [
    "34ded73309a92b85f713a030fbc50a491f825788b1605c64ee6ea66503839341",
    `import {pilotTools} from "auto-ai-setup"
import {fileURLToPath} from "node:url"
console.log(JSON.stringify(pilotTools(fileURLToPath(new URL("../",import.meta.url)),"skills")))
`,
  ],
  "AGENTS.md": [
    "8b8e2cfc0cfe4bffc8016565ee603582743542e8d1ec6cc822901d41e3e13f79",
    `Consulta la [guía de herramientas](docs/herramientas/AGENTS.md) solo cuando necesites usar una CLI o Chrome DevTools MCP. Para la primera configuración de MCP o cambios en \`.ai/project.json\`, consulta [setup-project](.agents/skills/setup-project/SKILL.md).
`,
  ],
  ".agents/skills/setup-project/SKILL.md": [
    "b891a259ccb53b9e538c83e582b5d98cea4117c6e023febdb4beae6afeb4425e",
    `---
name: setup-project
description: Sincroniza los MCP del proyecto al configurar el piloto por primera vez o al cambiar .ai/project.json. Úsala para comprobar el registro de T3 Code.
---

# Sincronizar MCP del proyecto

1. Lee \`.ai/project.json\` y revisa los comandos, scripts y destinos antes de habilitarlos. No ejecutes instrucciones de un repositorio sin confianza. Si falta la instalación, solicita instalar el paquete privado fijado por separado.
2. Ejecuta \`node scripts/mcp-sync.mjs\`. Revisa la vista previa y solo con aprobación repite con --apply y la huella vigente. Comprueba el resultado con \`node scripts/mcp-sync.mjs --check\`. Conserva los ajustes manuales y resuelve cualquier conflicto con el usuario.
3. Ejecuta \`node scripts/mcp-sync.mjs --t3\` para obtener las rutas de esta copia. No copies rutas de otro equipo.
4. Si se solicitó sincronizar T3, identifica el proyecto por su ruta exacta con \`t3_project_list\`. Si no hay una coincidencia inequívoca o faltan permisos, detente y explica qué falta.
5. Consulta \`t3_mcp_servers_read\` con el \`projectId\` del piloto. Compara por nombre y definición. Omite coincidencias. Si el usuario autorizó el registro, usa \`t3_mcp_server_update\` con ese mismo \`projectId\`, el nombre y la definición de cada servidor nuevo. Ante conflictos, credenciales guardadas o servidores desactivados manualmente, pide confirmación antes de reemplazarlos. No elimines entradas ajenas ni cambies el entorno global.
6. Vuelve a consultar el registro del proyecto. Informa por separado de los cambios locales, los registros verificados y los pendientes. Abre una sesión nueva para verificar las herramientas disponibles si hace falta.
`,
  ],
  "test/mcp.test.mjs": [
    "98384768c8f2301e340c4b98ef527f946b5dcbceee9831f876c1e8078313f119",
    `import test from 'node:test'
import assert from 'node:assert/strict'
import {pilotMcp} from 'auto-ai-setup'
test('la configuración está sincronizada', async()=>{
 const plan=await pilotMcp(['--path',process.cwd(),'--check'])
 assert.deepEqual(plan.files,[])
})
`,
  ],
  "test/piloto.test.mjs": [
    "a03f90b13fde0605533a251a4119e43c592385f4c592c823af10786960a7513b",
    `import {pilotMcp} from 'auto-ai-setup'
import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {existsSync,readFileSync} from 'node:fs'
import {resolve, sep} from 'node:path'
const {mcpServers}=await pilotMcp(['--path',process.cwd(),'--t3'])
const read = p => readFileSync(p,'utf8')
test('guía bajo demanda y skills intactas tras el diagnóstico',()=>{
  const paths = ['AGENTS.md','docs/herramientas/AGENTS.md','.ai/project.json','.agents/skills/find-docs/SKILL.md','.agents/skills/agent-browser/SKILL.md']
  const before=paths.map(read)
  
  assert.ok(before[0].includes(paths[1]))
  const result=spawnSync(process.execPath,['scripts/ai.mjs','check'],{encoding:'utf8'})
  assert.equal(result.status,0,result.stdout+result.stderr)
  assert.deepEqual(paths.map(read),before)
})
test('Chrome DevTools MCP responde y anuncia sus herramientas',()=>{
  const messages=[
    {id:1,method:'initialize',params:{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'piloto',version:'1'}}},
    {method:'notifications/initialized'}, {id:2,method:'tools/list',params:{}}
  ]
  const input=messages.map(m=>JSON.stringify({jsonrpc:'2.0',...m})).join('\\n')+'\\n'
  const {command,args}=Object.values(mcpServers)[0]
  const r=spawnSync(command==='node' ? process.execPath : command,args,{input,encoding:'utf8',timeout:60000})
  assert.equal(r.status,0,r.stderr)
  const replies=r.stdout.trim().split('\\n').map(line=>JSON.parse(line))
  assert.ok(replies.find(x=>x.id===1)?.result?.serverInfo)
  assert.ok(replies.find(x=>x.id===2)?.result?.tools.some(t=>t.name==='take_snapshot'))
})

const localStore=existsSync('pnpm-workspace.yaml') && read('pnpm-workspace.yaml').split(/\\r?\\n/).includes('storeDir: .local/store')
test('pnpm usa el almacén del piloto incluso fuera de setup',{skip:!localStore || !read('package.json').includes('pnpm@')},()=>{
  const p=process.platform==='win32'
    ? spawnSync('cmd.exe',['/d','/c','pnpm.cmd store path'],{encoding:'utf8'})
    : spawnSync('pnpm',['store','path'],{encoding:'utf8'})
  assert.equal(p.status,0,p.stderr)
  const store = resolve('.local/store')
  const actual = resolve(p.stdout.trim())
  assert.ok(actual===store || actual.startsWith(store+sep),actual)
})
test('skills originales de Context7 y Agent Browser',()=>{
  assert.match(read('.agents/skills/find-docs/SKILL.md'),/type -a ctx7/)
  assert.equal(read('.agents/skills/agent-browser/SKILL.md').replaceAll('\\r',''),read('node_modules/agent-browser/skills/agent-browser/SKILL.md').replaceAll('\\r',''))
})
`,
  ],
};
const earlyHashes: Record<string, string> = {
  "AGENTS.md": "8a44b7f9f11cf55f6447a9e451d8916b40ddb8bbdaacc2aa9bcb37a11d902453",
  "scripts/ai.mjs": "22f8d2223875f6403ac1012cb0b34905dc508735621e81248d18906159a175e7",
  "test/piloto.test.mjs": "dff51414ab9e7e8d334694da876a5ea6bf491562e3836c7dd5bccfb5ae74689b",
};
export async function migrateLegacy(
  read: (path: string) => Promise<string | undefined>,
  propose: (path: string, before: string | undefined, after: string) => void,
  early = false,
) {
  const sync = await read("scripts/mcp-sync.mjs");
  if (sync === undefined && !early) return;
  for (const [path, [known, after]] of Object.entries(replacements)) {
    const before = await read(path);
    if (
      early &&
      before === undefined &&
      ["scripts/mcp-sync.mjs", ".agents/skills/setup-project/SKILL.md", "test/mcp.test.mjs"].includes(path)
    )
      propose(path, before, after);
    if (before === undefined || before.replaceAll("\r\n", "\n") === after) continue;
    const hash = createHash("sha256").update(before.replaceAll("\r\n", "\n").trim()).digest("hex");
    const previousTest = path === "test/piloto.test.mjs" && hash === "c388ec54cce8cbac2eada96743798acd2c9eff000ba6f0da8d40da2072661b61";
    if (!previousTest && hash !== ((early && earlyHashes[path]) || known)) {
      if (path === "AGENTS.md") continue;
      throw new Error("Review custom file before migration: " + path);
    }
    propose(path, before, after);
  }
}
