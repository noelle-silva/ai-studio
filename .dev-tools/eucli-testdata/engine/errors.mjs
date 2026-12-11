// 测试数据生成器的统一错误类型。
// 所有可预期的失败都以明确中文消息抛出，CLI 据此区分参数错误与运行期失败。
export class TestDataError extends Error {
  constructor(message, options) {
    super(message, options)
    this.name = 'TestDataError'
  }
}
