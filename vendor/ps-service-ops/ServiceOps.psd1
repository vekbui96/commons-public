@{
  RootModule        = 'ServiceOps.psm1'
  ModuleVersion     = '0.1.0'
  GUID              = '5d0f6c1e-7a43-4c1b-9b8e-2f6a3c9d4e71'
  Author            = 'homelab'
  Description       = 'NSSM service operations for server-pc: private Parameters key, ACL restore, non-admin probe, NSSM env editor, byte[]-safe health probe, elevation check, restart/verify/rollback. Vendored by consumers from vekbui96/homelab packages/ps-service-ops.'
  PowerShellVersion = '5.1'
  FunctionsToExport = @(
    'Test-IsWindowsHost', 'Test-IsElevated', 'Assert-Elevated',
    'ConvertTo-SidString', 'Get-SddlDaclAces', 'Test-SddlReadRight', 'Get-KeyAclProblems', 'New-PrivateKeyDacl',
    'Get-HealthBodyText', 'ConvertFrom-HealthBody', 'Test-ActuatorUpBody', 'Test-HealthOkBody',
    'Test-NssmEnvLine', 'Get-NssmEnvNames', 'Get-NssmEnvListProblems', 'Get-NssmEnvWritePlan', 'Get-UpdatedEnvList', 'Merge-NssmEnvList',
    'Test-BindAddress', 'Test-LoopbackOnly',
    'Get-ServiceParamsPath', 'Resolve-AccountSid', 'Get-KeySddl', 'Set-KeyDacl',
    'Assert-ServiceParamsKeyPrivate', 'Restore-ServiceParamsKey', 'Protect-ServiceParamsKey',
    'Test-NonAdminRegistryOpen', 'Get-NonAdminProbeText',
    'Get-NssmServiceEnv', 'Set-NssmServiceEnv', 'Set-NssmServiceEnvValue',
    'Get-ListenerPid', 'Get-ServicePid', 'Invoke-HealthRequest', 'Wait-HttpHealthy',
    'Invoke-RestartVerifyRollback', 'Invoke-KeyAclCheck'
  )
  CmdletsToExport   = @()
  VariablesToExport = @()
  AliasesToExport   = @()
}
