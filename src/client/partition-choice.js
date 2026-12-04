/**
 * 「点这个区要不要真的发请求」——纯判定，单独成文件是为了能离线测试。
 *
 * 为什么需要它：v14-b 曾在这里写错过一次，而且错得很隐蔽。
 *
 * 原实现是 `if (busy || name === view.own) return;`。它想表达的是「点当前区
 * 等于没变化，不用发请求」。但 `own` 在**未选定**时会回退成默认区名
 * （`sessionPartition()` 的既有行为，不能改），于是用户在一个从没选过的会话里
 * 点「default」——这恰恰是最该发请求的一次——会被判成「没变化」直接 return。
 *
 * 后果：请求永远发不出去 ⇒ `chosen` 永远是 false ⇒ 输入框永久被拦，
 * 用户被迫去选一个自己并不想要的区才能解锁。现象就是
 * 「选默认没用，必须换一个区才锁定」。
 *
 * 正确判据必须把「在哪个区」和「有没有选过」分开看：
 *   - 已锁定（chosen=true）且点的就是当前区 ⇒ 真没变化，短路；
 *   - 未锁定（chosen=false）⇒ 无论点哪个区（包括当前显示的回退值）都要发请求，
 *     因为这一次点击的意义是「作出选择」，不是「切换分区」。
 *
 * @param {boolean} busy - 有请求在飞，避免重复提交。
 * @param {{chosen: boolean, own: string} | null} view - 当前视图状态。
 * @param {string} name - 用户点击的分区名。
 * @returns {boolean} true ⇒ 应当短路（不发请求）。
 */
export function shouldSkipChoose(busy, view, name) {
  if (busy) return true;
  // 没有视图 = 还没读到状态，发请求也没有意义（也没有 own 可比）。
  if (view === null || typeof view !== "object") return true;
  // 关键：只有「已经选过」时，「点当前区」才等价于「没变化」。
  // 没选过时 own 是回退值，点它是一次真实的选择动作。
  return view.chosen === true && name === view.own;
}
