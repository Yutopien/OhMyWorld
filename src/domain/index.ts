/** 常驻成员创建、名单、移除和配置，以及可供入口识别的业务错误。 */
export { MemberError, MemberManager } from './MemberManager';
/** 成员操作的请求、回执、依赖接口及任务处置约定。 */
export type {
  CreateMemberInput, CreateMemberReceipt, MemberActor, MemberConfigPolicy, MemberManagerDependencies,
  MemberRecordReader, MemberRecords, MemberRecordTransaction, MemberTaskDisposition, RemoveMemberInput,
  ResolvedMemberRole, UpdateMemberConfigInput,
} from './MemberManager';
