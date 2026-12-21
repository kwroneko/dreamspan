/** LCM audiences are sets of character IDs. The reserved member selects one workflow history.
 * An ordinary story has no such member. Empty stageId denotes this workflow's reply. */
export const stageToken = (workflowRef: string, stageId: string) => "@agent:" + JSON.stringify([workflowRef, stageId])

export const agentToken = (ids?: readonly string[]) => ids?.find((id) => id.startsWith("@agent:"))
export const characterIds = (ids?: readonly string[]) => {
  if (!agentToken(ids)) return ids
  const rest = ids!.filter((id) => !id.startsWith("@agent:"))
  return rest.length ? rest : undefined
}

export const tokenStage = (token: string) => (JSON.parse(token.slice(7)) as [string, string])[1]
