// 多用户（事项 45）——身份 → 数据目录映射。
//
// 设计要点：默认用户（第一位、历史数据的所有者）继续使用「根目录」布局
// （<root>/ledger.json、sources.json、credentials.*），所以单人场景与今天逐字节
// 一致——CLI、插件、服务都不需要知道「多用户」存在。其余用户各自拥有
// <root>/users/<userId>/ 一个独立目录，账本、来源配置、同步凭据、缓存全部落在
// 自己目录下，互不可见。
//
// 这样「迁移」只是：首次启动时在根目录写一份 users.json（列出默认用户），
// 不做任何文件搬移；旧数据天然就是默认用户的数据。
import { join } from 'node:path'

// 默认用户的固定 id。它不是一个随机 id，因为它的数据目录就是根目录本身。
// 保留 'owner' 作为保留用户名，普通用户 id 形如 usr_xxxxxxxxxxxx。
export const DEFAULT_OWNER_ID = 'owner'

// 某用户的数据目录。默认用户恒为根目录；其他用户在 users/<id> 下。
export function userDataDir(root, userId) {
  if (!userId || userId === DEFAULT_OWNER_ID) return root
  return join(root, 'users', userId)
}

// 用户私有子目录（如缓存）的绝对路径。
export function userCacheDir(root, userId) {
  return join(userDataDir(root, userId), 'cache')
}
