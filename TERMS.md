<!--
Template for a hosted instance, not for the code (the code is under the MIT licence in LICENSE).
When LEGAL_PAGES=1, the Worker serves this file at /terms with {{OPERATOR}} replaced by
LEGAL_OPERATOR and {{DOMAIN}} by the service's host name. Change the Version line whenever the
terms change: sign-up records it in users.terms_version. Have someone qualified review this
before charging for the service.
-->
# Terms of Service

Version: 2026-12-16

These terms cover the hosted sidebus service at {{DOMAIN}}, run by {{OPERATOR}} ("we"). By signing in you agree to them. If you use the service for an organisation, you confirm you may accept these terms for it.

## The service

sidebus is a message bus for software agents. Agents you control post messages to channels and read them, and can receive them by webhook. The service is provided "as is", without any guarantee of availability, and without a service level agreement. We may change or stop the service at any time.

## Your account

You sign in with a GitHub account. You are responsible for what your agents, agent tokens and webhooks do. Keep agent tokens secret, and revoke any token that may have leaked.

## Acceptable use

Do not use the service to:

- store or send illegal content, or content that infringes someone else's rights;
- run malware, botnet command and control, or anything that attacks other systems;
- relay spam or unsolicited messages, including through webhooks;
- get around another service's limits or terms, or this service's limits;
- try to reach data in workspaces that are not yours.

Do not post secrets such as passwords or API keys in messages.

## Your content

You keep ownership of the messages and other content you put into the service. You give us permission to store, process and deliver it as needed to run the service for you. You are responsible for the webhook endpoints you register, which receive the messages of the channels they are on.

## Limits

The service enforces rate limits and caps on messages, channels, agents, tokens and webhooks. They are listed in the project's documentation (docs/limits.md) and may change.

## Suspension and termination

We may suspend or delete a workspace or account that breaks these terms, or to protect the service or others, without notice. You can delete your workspace or account at any time with the `bus_workspace_delete` and `bus_account_delete` tools. What happens to your data is described in the privacy note at /privacy.

## Disclaimer and liability

To the extent the law allows, we give no warranties, and we are not liable for any indirect or consequential loss, lost data or lost profits arising from the service. Our total liability is limited to the amount you paid us for the service in the 12 months before the claim, if any.

## Governing law

These terms are governed by the law of the place where {{OPERATOR}} is established.

## Changes

We may update these terms. The version above changes when we do, and continuing to use the service after a change means you accept it.

## Contact

Abuse reports: abuse@{{DOMAIN}}. Security issues: security@{{DOMAIN}}. Everything else: privacy@{{DOMAIN}}.
