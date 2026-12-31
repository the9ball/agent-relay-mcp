// agent-relay の Worker のエントリーポイント。
//
// Workers は、エントリーポイントが export するものを関数、クラス、ハンドラーのオブジェクトに限る
// (文字列などの定数を export すると起動しない)。ここでは Durable Object のクラスと既定のハンドラーだけを
// export し、定数やほかの関数は src/mcp.js と src/relay.js から読む。

import { RelayDO } from "./relay.js";
import { handler } from "./mcp.js";

export { RelayDO };
export default handler;
