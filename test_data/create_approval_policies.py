"""Writes the identifier policies the approval API authorizes third-party clients against.

A client may only write the identifier names its own customer is registered for, and only point
an approval at a source matching one of the customer's source configs. A source config's baseUri
may start with {apiUrl} or {fixtureBucketUrl}, which are replaced by this environment's API URL
and by the bucket serving the clinical trial fixtures, so they follow the environment the data is
seeded in. The fixture bucket is declared in template/e2e_pipeline_template.yml and named after
the account, as that stack exports nothing. A source config may also name the mapping used to
index and view its sources; without one the approval API falls back to a basic view.
There is no API for registering them, so the policies are written straight to the approvals table,
and the table name is published as /test/ApprovalsTable for the tests to find.

The policies are rewritten on every run, so drift is corrected.

Usage: uv run --frozen create_approval_policies.py [--dry-run]
"""

import json
import sys
from typing import Optional

import boto3
from boto3.dynamodb.types import TypeSerializer

import common
from common import get_account_id, e2e_account

ssm = boto3.client('ssm')
sts = boto3.client('sts')
dynamodb = boto3.client('dynamodb')
serializer = TypeSerializer()

APPROVALS_TABLE_PARAMETER = '/test/ApprovalsTable'
APPROVALS_TABLE_PREFIX = 'nva-approvals-'
IDENTIFIER_POLICY_SORT_KEY = 'IdentifierPolicy'
API_URL_PLACEHOLDER = '{apiUrl}'
FIXTURE_BUCKET_URL_PLACEHOLDER = '{fixtureBucketUrl}'
FIXTURE_BUCKET_PREFIX = 'approval-source-fixtures-'

DEFAULT_POLICIES_FILE = './approvals/identifier_policies.json'


def find_approvals_table() -> Optional[str]:
    tables = [name
              for page in dynamodb.get_paginator('list_tables').paginate()
              for name in page['TableNames']
              if name.startswith(APPROVALS_TABLE_PREFIX)]
    if len(tables) > 1:
        raise RuntimeError(
            f'Expected at most one table named {APPROVALS_TABLE_PREFIX}*, found {tables}')
    return tables[0] if tables else None


def put_identifier_policy(table_name: str, customer_identifier: str,
                          allowed_identifier_names: list, source_configs: list) -> None:
    dynamodb.put_item(
        TableName=table_name,
        Item={
            'PK0': {'S': f'Customer:{customer_identifier}'},
            'SK0': {'S': IDENTIFIER_POLICY_SORT_KEY},
            'type': {'S': IDENTIFIER_POLICY_SORT_KEY},
            'customerIdentifier': {'S': customer_identifier},
            'allowedIdentifierNames': {'L': [{'S': name}
                                             for name in allowed_identifier_names]},
            'sourceConfigs': serializer.serialize(source_configs)
        })


def fixture_bucket_url() -> str:
    account = sts.get_caller_identity()['Account']
    return f'https://{FIXTURE_BUCKET_PREFIX}{account}.s3.{sts.meta.region_name}.amazonaws.com/'


def to_base_uri(base_uri: str) -> str:
    if FIXTURE_BUCKET_URL_PLACEHOLDER in base_uri:
        base_uri = base_uri.replace(FIXTURE_BUCKET_URL_PLACEHOLDER, fixture_bucket_url())
    return base_uri.replace(API_URL_PLACEHOLDER, common.API_URL)


def to_source_config(source_config: dict) -> dict:
    seeded_source_config = {
        'baseUri': to_base_uri(source_config['baseUri']),
        'authentication': source_config['authentication']
    }
    if 'mapping' in source_config:
        seeded_source_config['mapping'] = source_config['mapping']
    return seeded_source_config


def describe_source(source_config: dict) -> str:
    mapping = source_config.get('mapping')
    base_uri = source_config['baseUri']
    return f'{base_uri} (mapping {mapping})' if mapping else base_uri


def seed_policy(policy: dict, customers: dict, table_name: str, dry_run: bool) -> None:
    customer_uri = common.require_customer_uri(customers, policy['cristinOrganization'])
    customer_identifier = customer_uri.rsplit('/', 1)[-1]
    allowed_identifier_names = policy['allowedIdentifierNames']
    source_configs = [to_source_config(source_config)
                      for source_config in policy['sourceConfigs']]
    source_descriptions = [describe_source(source_config) for source_config in source_configs]

    if dry_run:
        print(f'Would let {customer_identifier} write {allowed_identifier_names} '
              f'with sources under {source_descriptions}')
        return

    put_identifier_policy(table_name, customer_identifier, allowed_identifier_names,
                          source_configs)
    print(f'{customer_identifier} may write {allowed_identifier_names} '
          f'with sources under {source_descriptions}')


def run(policies_file: str = DEFAULT_POLICIES_FILE, dry_run: bool = False) -> None:
      print('Writing approval identifier policies...')
      if dry_run:
          print('Dry run: nothing is written')

      table_name = find_approvals_table()
      if table_name is None:
          print(f'Found no {APPROVALS_TABLE_PREFIX}* table, skipping the identifier policies')
          return

      with open(policies_file) as file:
          policies = json.load(file)['policies']

      customers = common.customer_uri_by_cristin_organization()
      print(f'Approvals table: {table_name}')

      for policy in policies:
          seed_policy(policy, customers, table_name, dry_run)

      if dry_run:
          print(f'Would set {APPROVALS_TABLE_PARAMETER} to {table_name}')
      else:
          ssm.put_parameter(Name=APPROVALS_TABLE_PARAMETER, Value=table_name,
                            Type='String', Overwrite=True)
          print(f'Set {APPROVALS_TABLE_PARAMETER} to {table_name}')


if __name__ == '__main__':
  if get_account_id() == e2e_account:
    run(dry_run='--dry-run' in sys.argv)
  else:
    sys.exit('Use e2e account when running this script')
