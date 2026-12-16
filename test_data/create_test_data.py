import import_users_new
import delete_publications
import create_external_clients
import create_approval_policies
import sys
from common import get_account_id, e2e_account

if get_account_id() == e2e_account:
  import_users_new.run('./users/testdata_user.json', True)
  import_users_new.run('./users/test_users_new.json', False)
  delete_publications.run()
  create_external_clients.run('./clients/external_clients.json')
  create_approval_policies.run('./approvals/identifier_policies.json')
else:
  sys.exit('Use e2e account when running this script')