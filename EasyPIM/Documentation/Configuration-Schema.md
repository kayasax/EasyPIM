# EasyPIM Configuration Schema

## Overview
This document defines the complete schema for EasyPIM configuration files, including both policy management and assignment orchestration.

## JSON Schema (editor validation)

A machine-readable schema is published at `docs/schema/pim-configuration.schema.json`. Add it to your config for autocomplete and validation in VS Code:

```json
{ "$schema": "https://raw.githubusercontent.com/kayasax/EasyPIM/main/docs/schema/pim-configuration.schema.json" }
```

Validate from PowerShell: `Test-Json -Path .\pim-config.json -SchemaFile .\docs\schema\pim-configuration.schema.json`. The schema also covers the array policy formats (`Policies` as an array with `RoleName`, and the top-level `EntraRolePolicies` / `AzureRolePolicies` / `GroupPolicies`). The legacy root keys of `EasyPIM/config/enhanced-sample-config.json` (`AzureRoles` as an array, `EntraIDRoles`...) are still supported by the orchestrator but legacy, and not covered by the schema. Note that `principalType` defaults to `User` and `duration` may be omitted (permanent), so the schema does not require them.

## Root Configuration Object

```json
{
  "PolicyTemplates": { /* Policy Templates Object */ },
  "EntraRoles": { /* Entra Roles Configuration */ },
  "AzureRoles": { /* Azure Roles Configuration */ },
  "GroupRoles": { /* Group Role Policies Configuration */ },
  "Assignments": { /* Assignments Configuration */ }
}
```

## Policy Templates

Policy templates allow reusable policy configurations across multiple roles.

```json
{
  "PolicyTemplates": {
    "TemplateName": {
      "ActivationDuration": "string (ISO 8601 duration, e.g., 'PT2H')",
      "ActivationRequirement": "string (comma-separated: 'MultiFactorAuthentication', 'Justification')",
  // Accepted values (case-sensitive): "None", "MultiFactorAuthentication", "Justification", "Ticketing"
  // Multiple values must be comma-separated with exact casing
      "ApprovalRequired": "boolean",
      "AllowPermanentEligibility": "boolean",
      "MaximumEligibilityDuration": "string (ISO 8601 duration, e.g., 'P30D')",
      "AllowPermanentActiveAssignment": "boolean",
      "MaximumActiveAssignmentDuration": "string (ISO 8601 duration)",
      "Approvers": [
        {
          "id": "string (Azure AD Object ID)",
          "description": "string (display name)"
        }
      ],
      "AuthenticationContext_Enabled": "boolean",
      "AuthenticationContext_Value": "string",
      "Notification_EligibleAssignment_Alert": {
        "isDefaultRecipientEnabled": "string ('true' or 'false')",
        "notificationLevel": "string ('All', 'Critical', etc.)",
        "Recipients": ["string (email addresses)"]
      },
      "Notification_EligibleAssignment_Assignee": {
        "isDefaultRecipientEnabled": "string ('true' or 'false')",
        "notificationLevel": "string ('All', 'Critical', etc.)",
        "Recipients": ["string (email addresses)"]
      },
      "Notification_EligibleAssignment_Approver": {
        "isDefaultRecipientEnabled": "string ('true' or 'false')",
        "notificationLevel": "string ('All', 'Critical', etc.)",
        "Recipients": ["string (email addresses)"]
      },
      "Notification_ActiveAssignment_Alert": {
        "isDefaultRecipientEnabled": "string ('true' or 'false')",
        "notificationLevel": "string ('All', 'Critical', etc.)",
        "Recipients": ["string (email addresses)"]
      },
      "Notification_ActiveAssignment_Assignee": {
        "isDefaultRecipientEnabled": "string ('true' or 'false')",
        "notificationLevel": "string ('All', 'Critical', etc.)",
        "Recipients": ["string (email addresses)"]
      },
      "Notification_ActiveAssignment_Approver": {
        "isDefaultRecipientEnabled": "string ('true' or 'false')",
        "notificationLevel": "string ('All', 'Critical', etc.)",
        "Recipients": ["string (email addresses)"]
      },
      "Notification_Activation_Alert": {
        "isDefaultRecipientEnabled": "string ('true' or 'false')",
        "notificationLevel": "string ('All', 'Critical', etc.)",
        "Recipients": ["string (email addresses)"]
      },
      "Notification_Activation_Assignee": {
        "isDefaultRecipientEnabled": "string ('true' or 'false')",
        "notificationLevel": "string ('All', 'Critical', etc.)",
        "Recipients": ["string (email addresses)"]
      },
      "Notification_Activation_Approver": {
        "isDefaultRecipientEnabled": "string ('true' or 'false')",
        "notificationLevel": "string ('All', 'Critical', etc.)",
        "Recipients": ["string (email addresses)"]
      }
    }
  }
}
```

## Entra Roles Configuration

### Policy Configuration
```json
{
  "EntraRoles": {
    "Policies": {
      "RoleName": {
        // Option 1: Use Template
        "Template": "string (template name from PolicyTemplates)",

        // Option 2: Inline Policy (all policy properties as above)
        "ActivationDuration": "string",
        "ActivationRequirement": "string",
        // ... other policy properties
      }
    }
  }
}
```

## Azure Roles Configuration

### Policy Configuration
```json
{
  "AzureRoles": {
    "Policies": {
      "RoleName": {
        "Scope": "string (required - Azure resource scope)",
        // Option 1: Use Template
        "Template": "string (template name from PolicyTemplates)",

        // Option 2: Inline Policy
        "ActivationDuration": "string",
        "ActivationRequirement": "string",
        // ... other policy properties
      }
    }
  }
}
```

## Group Role Policies Configuration

The preferred section name is `GroupRoles`. Each key under `Policies` can be either:
- A GUID (interpreted as `GroupId` directly), or
- A non-GUID string (interpreted as `GroupName`, resolved to `GroupId` at runtime).

Policies are defined per group role (`Member` / `Owner`). You can mix inline settings and template references.

> Recommendation: Use readable names only during early validation. Switch to stable GUIDs for production to avoid ambiguity if a display name is duplicated or changed.

### Policy Configuration (per group)
```json
{
  "GroupRoles": {
    "Policies": {
      "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee": {
        "Member": {
          "Template": "Standard"
        },
        "Owner": {
          "ActivationDuration": "PT4H",
          "ActivationRequirement": "Justification"
        }
      },
      "MyReadableGroupName": {
        "Member": {
          "ActivationDuration": "PT2H",
          "ActivationRequirement": "MultiFactorAuthentication,Justification"
        }
      }
    }
  }
}
```

Inline role policy objects accept the same properties as templates (ActivationDuration, ActivationRequirement, ApprovalRequired, notification blocks, etc.).

## Assignments Configuration

⚠️ **CRITICAL**: All assignments MUST use `principalId` (Azure AD Object ID), NOT `principalName` or email addresses.

### Assignments Schema
```json
{
  "Assignments": {
    "EntraRoles": [
      {
        "roleName": "string (required - exact role name)",
        "assignments": [
          {
            "principalId": "string (required - Azure AD Object ID, e.g., '12345678-1234-1234-1234-123456789012')",
            "principalType": "string (optional - 'User' (default), 'Group', or 'ServicePrincipal')",
            "assignmentType": "string (required - 'Eligible' or 'Active')",
            "duration": "string (optional - ISO 8601 duration, omit for a permanent assignment)",
            "justification": "string (optional - reason for assignment)"
          }
        ]
      }
    ],
    "AzureRoles": [
      {
        "roleName": "string (required - exact role name)",
        "scope": "string (required - Azure resource scope)",
        "assignments": [
          {
            "principalId": "string (required - Azure AD Object ID)",
            "principalType": "string (optional - 'User' (default), 'Group', or 'ServicePrincipal')",
            "assignmentType": "string (required - 'Eligible' or 'Active')",
            "duration": "string (optional - ISO 8601 duration, omit for a permanent assignment)",
            "justification": "string (optional - reason for assignment)",
            "condition": "string (optional - ABAC role assignment condition expression)",
            "conditionVersion": "string (optional - condition language version, defaults to '2.0')"
          }
        ]
      }
    ],
    "Groups": [
      {
        "groupId": "string (required - Azure AD Group Object ID)",
        "roleName": "string (required - 'Owner' or 'Member')",
        "assignments": [
          {
            "principalId": "string (required - Azure AD Object ID)",
            "principalType": "string (optional - 'User' (default), 'Group', or 'ServicePrincipal')",
            "assignmentType": "string (required - 'Eligible' or 'Active')",
            "duration": "string (optional - ISO 8601 duration, omit for a permanent assignment)",
            "justification": "string (optional - reason for assignment)"
          }
        ]
      }
    ]
  }
}
```

## Common Data Types

### Duration Format (ISO 8601)
- **Hours**: `PT2H` (2 hours), `PT8H` (8 hours)
- **Days**: `P1D` (1 day), `P30D` (30 days)
- **Months**: `P1M` (1 month), `P6M` (6 months)
- **Years**: `P1Y` (1 year)

### Azure AD Object IDs
### Activation Requirement Values
- Accepted values are case-sensitive and must match exactly:
  - None
  - MultiFactorAuthentication
  - Justification
  - Ticketing
- You can combine multiple values separated by commas, for example: "MultiFactorAuthentication,Justification"`n- `AuthenticationContext` is not a real requirement value: it is controlled by `AuthenticationContext_Enabled` and `AuthenticationContext_Value`. If you put it in `ActivationRequirement` the orchestrator tolerates it, removes it automatically and logs a warning (the schema accepts it for that reason). When Authentication Context is enabled, `MultiFactorAuthentication` is also removed automatically (MfaAndAcrsConflict).

- **Format**: `12345678-1234-1234-1234-123456789012`
- **Source**: Azure AD portal, PowerShell (`Get-AzADUser`, `Get-AzADGroup`), Graph API
- **Never use**: Email addresses, display names, UPNs

### Role Assignment Conditions (ABAC)

Azure RBAC supports [attribute-based access control (ABAC) conditions](https://learn.microsoft.com/en-us/azure/role-based-access-control/conditions-overview) on role assignments. Conditions allow fine-grained access control — for example, restricting a Storage Blob Data Contributor to a specific container, or constraining which roles a [Role Based Access Control Administrator](https://learn.microsoft.com/en-us/azure/role-based-access-control/delegate-role-assignments-overview) can assign. Not all roles support conditions — for details see the linked documentation.

- **`condition`**: The condition expression string. Use the Azure Portal condition editor to build and copy the expression.
- **`conditionVersion`**: The condition language version. Currently always `"2.0"`. Omit to use the default.

Only supported for `Assignments.AzureRoles`. Entra ID and Group role assignments do not support conditions.

### Azure Resource Scopes

- **Subscription**: `/subscriptions/{subscription-id}`
- **Resource Group**: `/subscriptions/{subscription-id}/resourceGroups/{rg-name}`
- **Resource**: `/subscriptions/{subscription-id}/resourceGroups/{rg-name}/providers/{provider}/{resource}`

## Validation Rules

### Required Fields
1. **Policy Templates**: Template name, at least one policy property
2. **Policies**: Role name, either Template or inline policy properties
3. **Assignments**: roleName, principalId, assignmentType (principalType defaults to User)
4. **Azure Assignments**: Additional scope requirement
5. **Group Assignments**: Additional groupId requirement

### Data Validation
1. **principalId**: Must be valid GUID format
2. **duration**: Must be valid ISO 8601 duration
3. **assignmentType**: Must be 'Eligible' or 'Active'
4. **principalType**: When set, must be 'User', 'Group', or 'ServicePrincipal'

### Business Logic
1. **Active assignments**: duration is optional; when omitted the assignment is permanent (if the role policy allows it)
2. **Eligible assignments**: Duration is optional
3. **Azure role policies**: MUST have scope specified
4. **Template references**: Must exist in PolicyTemplates section

## Complete Example

```json
{
  "PolicyTemplates": {
    "StandardTemplate": {
      "ActivationDuration": "PT2H",
      "ActivationRequirement": "MultiFactorAuthentication,Justification",
      "ApprovalRequired": false,
      "AllowPermanentEligibility": false,
      "MaximumEligibilityDuration": "P30D"
    }
  },
  "EntraRoles": {
    "Policies": {
      "Security Reader": {
        "Template": "StandardTemplate"
      }
    }
  },
  "AzureRoles": {
    "Policies": {
      "Reader": {
        "Scope": "/subscriptions/12345678-1234-1234-1234-123456789012",
        "Template": "StandardTemplate"
      }
    }
  },
  "Assignments": {
    "EntraRoles": [
      {
        "roleName": "Security Reader",
        "assignments": [
          {
            "principalId": "87654321-4321-4321-4321-210987654321",
            "principalType": "User",
            "assignmentType": "Eligible",
            "justification": "Security team member"
          }
        ]
      }
    ],
    "AzureRoles": [
      {
        "roleName": "Reader",
        "scope": "/subscriptions/12345678-1234-1234-1234-123456789012",
        "assignments": [
          {
            "principalId": "87654321-4321-4321-4321-210987654321",
            "principalType": "User",
            "assignmentType": "Active",
            "duration": "PT8H",
            "justification": "Temporary access for project"
          }
        ]
      },
      {
        "roleName": "Storage Blob Data Contributor",
        "scope": "/subscriptions/12345678-1234-1234-1234-123456789012",
        "assignments": [
          {
            "principalId": "87654321-4321-4321-4321-210987654321",
            "principalType": "ServicePrincipal",
            "assignmentType": "Eligible",
            "condition": "((!(ActionMatches{'Microsoft.Storage/storageAccounts/blobServices/containers/blobs/read'})) OR (@Resource[Microsoft.Storage/storageAccounts/blobServices/containers:name] StringEquals 'my-container'))",
            "conditionVersion": "2.0"
          }
        ]
      }
    ]
  }
}
```

## Migration Guide

### From principalName to principalId
1. **Find Object IDs**: Use `Get-AzADUser -UserPrincipalName "user@domain.com" | Select-Object Id`
2. **Update Configuration**: Replace `"principalName": "user@domain.com"` with `"principalId": "object-id"`
3. **Validate**: Ensure all principalId values are valid GUIDs

### Deprecated Formats
- ❌ `"principalName": "user@domain.com"`
- ❌ `"principalName": "Display Name"`
- ✅ `"principalId": "12345678-1234-1234-1234-123456789012"`

## Error Prevention
1. **Always reference this schema** when creating configurations
2. **Use Object IDs only** - never names or emails
3. **Validate JSON structure** before deployment
4. **Test with -WhatIf** parameter first
5. **Use templates** for consistent policy application
