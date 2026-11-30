# 创建分支候选发布边界

隔离组件／浏览器通过只验证构建候选，不自动安装日常profile或重启DSH。正式liveGUI验收应使用现有服务URL刷新与已安装artifact核对，而非另起server。

本轮仅支持从当前 HEAD 创建分支，不涵盖删除分支、任意起点创建、分离 HEAD 检出、标签、远端、stash、合并或变基。

当前caseportable／packedrefs／hooks等保守限制与外部竞争观察窗口必须保留用户提示。
